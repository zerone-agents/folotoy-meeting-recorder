#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include "meeting_service_transport.h"
#include "meeting_service_probe.h"
#include "meeting_service_verify.h"
#include "meeting_time_client.h"
#include "meeting_time_http.h"
#include "meeting_ca.h"
#include "meeting_dns.h"
#include "esp_http_client.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/ssl.h"
#include "mbedtls/sha256.h"
#include "cJSON.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct {
    meeting_config config;
    meeting_time_anchor anchor;
    mbedtls_x509_crt ca;
    const meeting_clock_io *clock;
    void *user;
    bool (*cancelled)(void *);
    uint64_t authorized_ms,proof_ms;
    int64_t epoch;
    char hostname[181];
    bool verified;
} candidate;

/* ESP-TLS invokes the attach callback synchronously without user data.
 * The CA and date policy are specific to this task and this connection. */
static _Thread_local candidate *attaching;

static uint64_t now_ms(void *unused)
{
    (void)unused;
    int64_t us=esp_timer_get_time();
    return us<0?UINT64_MAX:(uint64_t)us/1000;
}
static bool stopped(void *ctx)
{
    candidate *c=ctx;
    return c->cancelled(c->user) || now_ms(NULL)-c->authorized_ms>=60000;
}
static int floor_read(void *ctx,int64_t *value)
{
    candidate *c=ctx;
    return stopped(c)?-1:c->clock->read_floor(c->clock->ctx,value);
}
static bool permitted(void *ctx,const meeting_service_request *r)
{
    /* Caller has authenticated this request and checked the permit ledger. */
    static const uint8_t empty[16]={0};
    return memcmp(r->permit,empty,16) && !stopped(ctx);
}
static bool random_nonce(void *ctx,uint8_t nonce[32])
{
    (void)ctx;
    esp_fill_random(nonce,32);
    return true;
}
static bool uptime(void *ctx,uint64_t *now)
{
    (void)ctx;
    *now=now_ms(NULL);
    return *now!=UINT64_MAX;
}
static bool time_cancelled(void *ctx)
{
    meeting_time_http *http=ctx;
    return stopped(http->cancel_ctx);
}
static bool signed_time(void *ctx,const meeting_service_request *r,int64_t *epoch)
{
    (void)r;
    candidate *c=ctx;
    char http_origin[190];
    int n=snprintf(http_origin,sizeof(http_origin),"http://%s",c->hostname);
    if(n<=0 || (size_t)n>=sizeof(http_origin)) return false;
    meeting_time_http http={c->config.origin,http_origin,stopped,c};
    meeting_time_client_io io={&http,random_nonce,uptime,time_cancelled,meeting_time_http_fetch};
    /* The coordinator serializes service attempts for this device. */
    static meeting_time_challenge challenge;
    if(meeting_time_client_candidate(&challenge,c->config.origin,&c->anchor,&io,epoch)!=MEETING_TIME_CLIENT_OK)
        return false;
    c->proof_ms=now_ms(NULL);
    return !stopped(c);
}

static int64_t date_value(const mbedtls_x509_time *t)
{
    return (((((int64_t)t->year*100+t->mon)*100+t->day)*100+t->hour)*100+t->min)*100+t->sec;
}
static int verify_date(void *ctx,mbedtls_x509_crt *cert,int depth,uint32_t *flags)
{
    candidate *c=ctx;
    if(!cert || !flags || depth<0 || stopped(c)) return -1;
    uint64_t elapsed=now_ms(NULL)-c->proof_ms;
    if(elapsed>=60000) return -1;
    time_t epoch=(time_t)(c->epoch+(int64_t)(elapsed/1000));
    struct tm t;
    if(!gmtime_r(&epoch,&t)) return -1;
    mbedtls_x509_time now={t.tm_year+1900,t.tm_mon+1,t.tm_mday,t.tm_hour,t.tm_min,t.tm_sec};
    /* Evaluate both date constraints at the authenticated epoch for every
     * certificate. Preserve every non-date error, including host and trust. */
    if(date_value(&now)<date_value(&cert->valid_from) ||
       date_value(&now)>date_value(&cert->valid_to)) return -1;
    *flags &= ~(MBEDTLS_X509_BADCERT_FUTURE | MBEDTLS_X509_BADCERT_EXPIRED);
    if(*flags) return -1;
    if(depth==0) c->verified=true;
    return 0;
}
static esp_err_t attach(void *config)
{
    if(!config || !attaching) return ESP_FAIL;
    mbedtls_ssl_conf_authmode(config,MBEDTLS_SSL_VERIFY_REQUIRED);
    mbedtls_ssl_conf_ca_chain(config,&attaching->ca,NULL);
    mbedtls_ssl_conf_verify(config,verify_date,attaching);
    return ESP_OK;
}
static bool matches(const meeting_config *expected,const char *body,size_t n)
{
    /* Device IDs and hex credential IDs have no escape sequences. Bound
     * nesting before cJSON recursion on the worker's small stack. */
    unsigned objects=0;
    for(size_t i=0;i<n;i++){
        if(!body[i] || body[i]=='\\' || body[i]=='[' || (body[i]=='{' && ++objects>2)) return false;
    }
    const char *end=NULL;
    cJSON *root=cJSON_ParseWithLengthOpts(body,n,&end,0);
    const cJSON *id=cJSON_GetObjectItemCaseSensitive(root,"deviceId");
    const cJSON *credential=cJSON_GetObjectItemCaseSensitive(root,"credentialId");
    const cJSON *caps=cJSON_GetObjectItemCaseSensitive(root,"capabilities");
    bool ok=end==body+n && cJSON_IsObject(root) && cJSON_GetArraySize(root)==3 &&
        cJSON_IsString(id) && !strcmp(id->valuestring,expected->device_id) &&
        cJSON_IsString(credential) && !strcmp(credential->valuestring,expected->credential_id) &&
        cJSON_IsObject(caps) && cJSON_GetArraySize(caps)==1 &&
        cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(caps,"upload"));
    cJSON_Delete(root);
    return ok;
}
static bool identity(void *ctx,const meeting_service_request *r,int64_t epoch)
{
    (void)r;
    candidate *c=ctx;
    c->epoch=epoch;
    char ip[16],url[260],authorization[520],body[512];
    int64_t start=esp_timer_get_time();
    if(start<0 || start>INT64_MAX-10000000 || stopped(c) ||
       !meeting_dns_resolve(c->hostname,stopped,c,start+10000000,ip)) return false;
    int n=snprintf(url,sizeof(url),"https://%s%s/meeting-service/device/identity",
                   ip,c->config.origin+8+strlen(c->hostname));
    if(n<0 || (size_t)n>=sizeof(url)) return false;
    esp_http_client_config_t cfg={.url=url,.common_name=c->hostname,.timeout_ms=3000,
        .disable_auto_redirect=true,.skip_cert_common_name_check=false,.crt_bundle_attach=attach};
    esp_http_client_handle_t h=esp_http_client_init(&cfg);
    if(!h) return false;
    bool ok=false;
    n=snprintf(authorization,sizeof(authorization),"Bearer %s",c->config.device_token);
    if(n<=0 || (size_t)n>=sizeof(authorization) || stopped(c) ||
       esp_http_client_set_method(h,HTTP_METHOD_GET)!=ESP_OK ||
       esp_http_client_set_header(h,"Host",c->config.origin+8)!=ESP_OK ||
       esp_http_client_set_header(h,"X-Meeting-Protocol-Version","1")!=ESP_OK ||
       esp_http_client_set_header(h,"Authorization",authorization)!=ESP_OK) goto done;
    /* open performs the mandatory TLS handshake before sending headers. */
    attaching=c;
    esp_err_t rc=esp_http_client_open(h,0);
    attaching=NULL;
    meeting_service_probe("candidate TLS");
    if(rc!=ESP_OK || !c->verified || stopped(c) || esp_http_client_fetch_headers(h)<0 ||
       esp_http_client_get_status_code(h)!=200) goto done;
    size_t used=0;
    while(!stopped(c) && used<sizeof(body)){
        int got=esp_http_client_read(h,body+used,(int)(sizeof(body)-used));
        if(got<0) break;
        if(!got){
            ok=esp_http_client_is_complete_data_received(h) && matches(&c->config,body,used);
            break;
        }
        used+=(size_t)got;
    }
done:
    esp_http_client_cleanup(h);
    for(size_t i=0;i<sizeof(authorization);i++) ((volatile char *)authorization)[i]=0;
    return ok && !stopped(c);
}

int meeting_service_transport_verify(const meeting_service_request *r,uint64_t authorized_ms,
    const meeting_clock_io *clock,bool (*cancelled)(void *),void *user,uint64_t *floor)
{
#if defined(ESP_PLATFORM) && !defined(CONFIG_MBEDTLS_CERTIFICATE_BUNDLE)
    /* Without this SDK feature esp_http_client silently skips attach. */
    return MEETING_SERVICE_INVALID;
#endif
    if(!r || !clock || !clock->read_floor || !floor || !cancelled || attaching ||
       r->op!=MEETING_SERVICE_AUTHORIZE || r->attempt.action==MEETING_SERVICE_CLEAR)
        return MEETING_SERVICE_INVALID;
    candidate *c=calloc(1,sizeof(*c));
    if(!c) return MEETING_SERVICE_UNCERTAIN;
    c->clock=clock;
    c->cancelled=cancelled;
    c->user=user;
    c->authorized_ms=authorized_ms;
    mbedtls_x509_crt_init(&c->ca);
    int rc=MEETING_SERVICE_INVALID;
    if(stopped(c) || !meeting_service_parse(r->payload,r->payload_size,meeting_ca_validate_pem,NULL,
           &c->config,c->anchor.key.public_key)) goto done;
    const char *origin=c->config.origin;
    size_t host_len=strcspn(origin+8,":");
    if(!host_len || host_len>=sizeof(c->hostname) ||
       mbedtls_sha256((const uint8_t *)origin,strlen(origin),c->anchor.origin_sha256,0) ||
       mbedtls_x509_crt_parse(&c->ca,(const unsigned char *)c->config.ca_pem,strlen(c->config.ca_pem)+1))
        goto done;
    memcpy(c->hostname,origin+8,host_len);
    meeting_service_verifier v={c,authorized_ms,now_ms,floor_read,permitted,signed_time,identity};
    int64_t epoch;
    rc=meeting_service_verify_candidate(&v,r,&epoch);
    if(!rc) *floor=(uint64_t)epoch;
done:
    mbedtls_x509_crt_free(&c->ca);
    meeting_config_clear(&c->config);
    free(c);
    return rc;
}

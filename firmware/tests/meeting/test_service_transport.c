#include "meeting_service_transport.h"
#include "meeting_ca.h"
#include "meeting_time_http.h"
#include "meeting_time_client.h"
#include "meeting_dns.h"
#include "esp_http_client.h"
#include "mbedtls/ssl.h"
#include "mbedtls/sha256.h"
#include <assert.h>
#include <string.h>

static const esp_http_client_config_t *cfg;
static int (*verify_cert)(void *,mbedtls_x509_crt *,int,uint32_t *);
static void *verification;
static int scenario,sent,reads;
static const int64_t epoch=1800000000;
static int read_floor(void *u,int64_t *out){(void)u;*out=epoch;return 0;}
static bool cancel(void *u){(void)u;return scenario==7;}
int64_t esp_timer_get_time(void){return 1000000;}
void esp_fill_random(void *p,size_t n){memset(p,1,n);}
int mbedtls_sha256(const unsigned char *p,size_t n,unsigned char out[32],int mode)
{(void)p;(void)n;(void)mode;memset(out,2,32);return 0;}
void mbedtls_x509_crt_init(mbedtls_x509_crt *c){memset(c,0,sizeof(*c));}
void mbedtls_x509_crt_free(mbedtls_x509_crt *c){(void)c;}
int mbedtls_x509_crt_parse(mbedtls_x509_crt *c,const unsigned char *p,size_t n)
{(void)c;(void)p;(void)n;return 0;}
void mbedtls_ssl_conf_authmode(mbedtls_ssl_config *c,int mode)
{(void)c;assert(mode==MBEDTLS_SSL_VERIFY_REQUIRED);}
void mbedtls_ssl_conf_ca_chain(mbedtls_ssl_config *c,mbedtls_x509_crt *ca,mbedtls_x509_crl *crl)
{(void)c;assert(ca && !crl);}
void mbedtls_ssl_conf_verify(mbedtls_ssl_config *c,int (*cb)(void *,mbedtls_x509_crt *,int,uint32_t *),void *ctx)
{(void)c;verify_cert=cb;verification=ctx;}
bool meeting_ca_validate_pem(const char *pem,uint8_t out[32],void *ctx)
{(void)pem;(void)out;(void)ctx;return true;}
void meeting_config_clear(meeting_config *c){memset(c,0,sizeof(*c));}
bool meeting_service_parse(const uint8_t *p,size_t n,meeting_ca_validate validate,void *u,meeting_config *c,uint8_t key[65])
{
    (void)p;(void)n;(void)u;assert(validate==meeting_ca_validate_pem);key[0]=4;
    strcpy(c->origin,"https://unit.test:8443");
    strcpy(c->device_id,"device");
    strcpy(c->credential_id,"hash");
    strcpy(c->device_token,"test-token");
    return true;
}
bool meeting_dns_resolve(const char *host,bool (*cancelled)(void *),void *u,int64_t deadline,char ip[16])
{
    assert(!strcmp(host,"unit.test") && !cancelled(u) && deadline>1000000);
    strcpy(ip,"192.0.2.1");
    return true;
}
bool meeting_time_http_fetch(void *u,const uint8_t nonce[32],char *response,size_t cap,size_t *n,int *status)
{
    const meeting_time_http *h=u;
    (void)nonce;(void)response;(void)cap;(void)n;(void)status;
    assert(!strcmp(h->http_origin,"http://unit.test") && !strcmp(h->https_origin,"https://unit.test:8443"));
    return true;
}
meeting_time_client_result meeting_time_client_candidate(meeting_time_challenge *c,const char *origin,
    const meeting_time_anchor *a,const meeting_time_client_io *io,int64_t *out)
{
    (void)c;(void)origin;assert(a->key.public_key[0]==4);
    uint8_t nonce[32];
    assert(io->random(io->ctx,nonce) && io->fetch(io->ctx,nonce,NULL,0,NULL,NULL));
    *out=epoch;
    return scenario==6?MEETING_TIME_CLIENT_FAILED:MEETING_TIME_CLIENT_OK;
}
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *config)
{
    cfg=config;
    assert(!strcmp(cfg->url,"https://192.0.2.1:8443/meeting-service/device/identity") &&
           !strcmp(cfg->common_name,"unit.test") && cfg->disable_auto_redirect && !cfg->skip_cert_common_name_check);
    return &reads;
}
int esp_http_client_set_method(void *h,int m){(void)h;assert(m==HTTP_METHOD_GET);return 0;}
int esp_http_client_set_header(void *h,const char *key,const char *value)
{
    (void)h;
    if(!strcmp(key,"Authorization")) assert(!strcmp(value,"Bearer test-token"));
    return 0;
}
int esp_http_client_open(void *h,int n)
{
    (void)h;(void)n;
    mbedtls_ssl_config conf;
    assert(cfg->crt_bundle_attach(&conf)==0);
    for(int depth=1;depth>=0;depth--){
        mbedtls_x509_crt cert={0};
        cert.valid_from=(mbedtls_x509_time){2025,1,1,0,0,0};
        cert.valid_to=(mbedtls_x509_time){2030,1,1,0,0,0};
        if(scenario==1 && !depth) cert.valid_to.year=2026;
        if(scenario==2 && depth) cert.valid_from.year=2029;
        uint32_t flags=MBEDTLS_X509_BADCERT_FUTURE;
        if(scenario==3) flags|=MBEDTLS_X509_BADCERT_CN_MISMATCH;
        if(scenario==4) flags|=MBEDTLS_X509_BADCERT_NOT_TRUSTED;
        if(verify_cert(verification,&cert,depth,&flags) || flags) return -1;
    }
    sent++;
    return 0;
}
int64_t esp_http_client_fetch_headers(void *h){(void)h;return 0;}
int esp_http_client_get_status_code(void *h){(void)h;return scenario==5?302:200;}
int esp_http_client_read(void *h,char *out,int n)
{
    (void)h;
    if(reads++) return 0;
    const char *json="{\"deviceId\":\"device\",\"credentialId\":\"hash\",\"capabilities\":{\"upload\":true}}";
    assert((int)strlen(json)<n);
    strcpy(out,json);
    if(scenario==8) out[14]='x';
    return (int)strlen(json);
}
bool esp_http_client_is_complete_data_received(void *h){(void)h;return true;}
int esp_http_client_cleanup(void *h){(void)h;return 0;}

int main(void)
{
    meeting_clock_io io={.read_floor=read_floor};
    meeting_service_request r={.op=2,.attempt.action=3,.payload=(const uint8_t *)"{}",.payload_size=2};
    for(scenario=0;scenario<=8;scenario++){
        sent=reads=0;
        uint64_t floor=0;
        int rc=meeting_service_transport_verify(&r,1000,&io,cancel,NULL,&floor);
        assert((rc==0)==(scenario==0));
        assert(floor==(scenario?0:(uint64_t)epoch));
        assert(sent==(scenario==0 || scenario==5 || scenario==8));
    }
    return 0;
}

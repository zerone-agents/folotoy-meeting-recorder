#include "bsp_locale.h"
#include "meeting_service_station.h"
#include "meeting_destination_command.h"
#include "meeting_service_legacy.h"
#include "meeting_service_device.h"
#include "meeting_service_nvs.h"
#include "meeting_service_slots.h"
#include "meeting_service_migration.h"
#include "meeting_service_floor.h"
#include "meeting_service_transport.h"
#include "meeting_service_probe.h"
#include "meeting_management_credential_nvs.h"
#include "meeting_clock_nvs.h"
#include "meeting_destination.h"
#include "meeting_wifi_boot.h"
#include "meeting_wifi_sha256.h"
#include "meeting_ca.h"
#include "meeting_sta.h"
#include "meeting_restore.h"
#include "meeting_network.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Only the coordinator may transfer ownership to the validation task.
 * A closed radio cannot authorize another request, even with a reused nonce. */
static meeting_service_ctx device;
static meeting_pairing_token token, prepared;
static uint8_t *pending;
static size_t pending_len;
static atomic_bool running, interrupted, reload, locked;
static portMUX_TYPE display_lock=portMUX_INITIALIZER_UNLOCKED;
static const char *label=BSP_LANG("未配置", "Not set");
static char hostname[201];

static void status(const char *value,const char *origin)
{
    char next[201]={0};
    if(origin&&strlen(origin)>8)snprintf(next,sizeof next,"%s",origin+8);
    portENTER_CRITICAL(&display_lock);
    label=value;
    if(origin)memcpy(hostname,next,sizeof next);
    portEXIT_CRITICAL(&display_lock);
}
void meeting_service_display(char *state,size_t n,char *host,size_t m)
{
    char copy[201];
    portENTER_CRITICAL(&display_lock);
    const char *value=label;
    memcpy(copy,hostname,sizeof copy);
    portEXIT_CRITICAL(&display_lock);
    snprintf(state,n,"%s",value);snprintf(host,m,"%s",copy);
}
static int acquire(void *u){(void)u;return atomic_exchange(&locked,true);}
static void release(void *u){(void)u;atomic_store(&locked,false);}
static int random_bytes(void *u,uint8_t out[16]){(void)u;esp_fill_random(out,16);return 0;}
static uint64_t tick(void *u){(void)u;return esp_timer_get_time()/1000;}
static bool cancelled(void *u){(void)u;return atomic_load(&interrupted);}
static int digest(void *u,const uint8_t *b,size_t n,uint8_t out[32])
{return meeting_wifi_sha256(u,b,n,out)?0:-1;}
static int read_management(void *u,uint8_t out[MEETING_MGMT_RECORD_SIZE])
{
    (void)u;
    nvs_handle_t h;
    if(nvs_open("meeting_mgmt",NVS_READONLY,&h)!=ESP_OK)return -1;
    meeting_mgmt_io io;
    int rc=meeting_mgmt_nvs_bind(&h,&io)?io.read(io.ctx,out):-1;
    nvs_close(h);return rc;
}
static int no_usb(void *u){(void)u;return -1;}
static int no_auth(void *u,uint32_t g,const uint8_t *nonce)
{(void)u;(void)g;(void)nonce;return -1;}
static const meeting_migration_io migration={.usb=no_usb,.auth=no_auth,.source=meeting_service_legacy_source,.management={.read=read_management}};
static int guard(void *u,const meeting_service_request *r)
{
    (void)u;
    if(r->op!=MEETING_SERVICE_CANCEL){
        if(atomic_load(&running)){
            if(r->op!=MEETING_SERVICE_AUTHORIZE||cancelled(NULL))return -1;
        }else if(!meeting_pairing_ble_session_valid(token))return -1;
    }
    meeting_mgmt_record identity={0};
    bool ok=meeting_mgmt_load(&migration.management,&identity)==MEETING_MGMT_OK&&
        identity.state==MEETING_MGMT_ACTIVE&&identity.generation==r->attempt.management_generation&&
        !memcmp(identity.device_id,r->attempt.management_id,16);
    meeting_mgmt_clear(&identity);
    if(!ok)return -1;
    if(r->op!=MEETING_SERVICE_AUTHORIZE)return 0;
    if(r->attempt.action==MEETING_SERVICE_FIRST)return meeting_service_permitted(r)?0:-1;
    if(r->attempt.action==MEETING_SERVICE_REBIND)return 0;
    return meeting_destination_ready(r)?0:-1;
}
static int verify(void *u,const meeting_service_request *r,uint64_t *floor)
{
    (void)u;
    nvs_handle_t h;
    if(nvs_open("meeting_clock",NVS_READWRITE,&h)!=ESP_OK)return -1;
    meeting_clock_io clock;
    int64_t t=0;
    int rc=-1;
    if(meeting_clock_nvs_bind(&h,&clock)){
        if(r->attempt.action==MEETING_SERVICE_CLEAR){
            if(!clock.read_floor(clock.ctx,&t)&&t>0){*floor=(uint64_t)t;rc=0;}
        }else if(!cancelled(NULL)){
            rc=meeting_service_transport_verify(r,device.started_ms,&clock,cancelled,NULL,floor);
            if(!rc&&r->attempt.action==MEETING_SERVICE_FIRST&&!meeting_service_floor_stage(r,*floor))rc=-1;
        }
    }
    nvs_close(h);return rc;
}
static int finish(void *u,const meeting_service_attempt *a,bool committed,uint64_t floor)
{
    (void)u;
    if(a->action==MEETING_SERVICE_FIRST)return meeting_service_floor_finish(a,committed,floor);
    if(!committed)return 0;
    nvs_handle_t h;
    if(nvs_open("meeting_clock",NVS_READWRITE,&h)!=ESP_OK)return -1;
    meeting_clock_io clock;int64_t t=0;
    bool ok=meeting_clock_nvs_bind(&h,&clock)&&!clock.read_floor(clock.ctx,&t)&&t>0&&
        floor<=4102444800ULL&&((uint64_t)t>=floor||clock.commit_floor(clock.ctx,(int64_t)floor))&&
        !clock.read_floor(clock.ctx,&t)&&t>0&&(uint64_t)t>=floor;
    nvs_close(h);return ok?0:-1;
}
/* Called only on the next authenticated preparation after the first
 * successful switch from a migrated service has been durably ACKed. */
static int retire_legacy(void *u,const uint8_t baseline[32])
{
    nvs_handle_t h;
    esp_err_t err=nvs_open("meeting_config",NVS_READONLY,&h);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 0;
    if(err!=ESP_OK)return -1;
    size_t n=0;
    err=nvs_get_blob(h,"active",NULL,&n);
    nvs_close(h);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 0;
    if(err!=ESP_OK||!n||meeting_service_legacy_check(u,baseline)||
       !meeting_destination_retirable(1))return -1;
    /* Confirm a standalone, readable Wi-Fi slot before retiring the
     * original combined Wi-Fi/service blob. Never erase a namespace. */
    meeting_config *wifi=calloc(1,sizeof(*wifi));
    if(!wifi)return -1;
    bool ok=meeting_wifi_boot_restore(wifi)&&wifi->ssid[0];
    meeting_config_clear(wifi);free(wifi);
    if(!ok||nvs_open("meeting_config",NVS_READWRITE,&h)!=ESP_OK)return -1;
    if(nvs_erase_key(h,"active")==ESP_OK)(void)nvs_commit(h);
    nvs_close(h);
    if(nvs_open("meeting_config",NVS_READONLY,&h)!=ESP_OK)return -1;
    err=nvs_get_blob(h,"active",NULL,&n);
    nvs_close(h);
    return err==ESP_ERR_NVS_NOT_FOUND?0:-1;
}

static int retired(void *u,unsigned slot,uint64_t generation)
{
    (void)u;(void)slot;
    return meeting_destination_retirable(generation)?0:-1;
}
void meeting_service_device_context(meeting_service_ctx *c)
{
    *c=(meeting_service_ctx){.legacy=meeting_service_legacy_check,.lock=acquire,.unlock=release,.guard=guard,.validate=verify,
        .finish=finish,.retire=retired,.retire_legacy=retire_legacy,.random=random_bytes,.now_ms=tick,.digest=digest};
    meeting_service_nvs_bind(c,24);
    meeting_migration_bind(c,&migration);
}

static void wipe_pending(void)
{
    if(pending){
        volatile uint8_t *p=pending;
        for(size_t i=0;i<pending_len;i++)p[i]=0;
        free(pending);pending=NULL;pending_len=0;
    }
}
void meeting_service_disconnect(void)
{
    if(!atomic_load(&running)&&!pending){
        prepared=(meeting_pairing_token){0};
        memset(device.live_challenge,0,sizeof device.live_challenge);
    }
}

bool meeting_service_receive(meeting_config_ble_inbox *box,meeting_pairing_token t,uint8_t *data,size_t n)
{
    meeting_service_request req;
    meeting_service_result result={.status=MEETING_SERVICE_MAINTENANCE};
    uint8_t reply[MEETING_SERVICE_RESPONSE_SIZE];
    if(n==74&&!memcmp(data,"MSE1",4)&&!pending&&!atomic_load(&running)&&meeting_pairing_ble_session_valid(t)){
        if(!device.read)meeting_service_device_context(&device);
        size_t size=sizeof reply;
        if(!meeting_service_station_ble(&device,t,data,n,reply,&size))
            (void)meeting_config_ble_reply(box,t,reply,size);
        return false;
    }
    if(pending||atomic_load(&running)||meeting_service_decode(data,n,&req)||
       !meeting_pairing_ble_session_valid(t))return false;
    token=t;
    if(!device.read)meeting_service_device_context(&device);
    bool defer=false;
    if(req.op==MEETING_SERVICE_AUTHORIZE){
        /* Do not accept a second Security2 session even if it echoes the nonce. */
        meeting_service_request prior;
        if(prepared.generation==t.generation&&prepared.session==t.session&&
           !service_read_prep(&device,&prior)&&service_same(&prior.attempt,&req.attempt)&&
           !memcmp(req.session,prior.session,16)&&!memcmp(req.challenge,prior.challenge,16)&&
           !memcmp(req.permit,prior.permit,16)&&prior.utc==req.utc&&
           tick(NULL)-device.started_ms<60000&&!guard(NULL,&req)){
            result.status=MEETING_SERVICE_PENDING;
            result.generation=req.attempt.generation;
            memcpy(result.digest,req.attempt.baseline,32);
            defer=true;
        }
    }else{
        int rc=meeting_service_step(&device,&req,&result);
        if(rc)result.status=MEETING_SERVICE_MAINTENANCE;
        if(!rc&&req.op==MEETING_SERVICE_PREPARE&&result.status==MEETING_SERVICE_PENDING)prepared=t;
    }
    if(meeting_service_encode(&req,&result,reply)||!meeting_config_ble_reply(box,t,reply,sizeof reply))return false;
    if(defer){pending=data;pending_len=n;}
    return defer;
}

static void validate_candidate(void)
{
    meeting_service_request r;
    meeting_service_result result={0};
    meeting_config *wifi=calloc(1,sizeof(*wifi));
    bool valid=!meeting_service_decode(pending,pending_len,&r);
    if(valid&&r.attempt.action!=MEETING_SERVICE_CLEAR){
        if(!wifi||!meeting_wifi_boot_restore(wifi)||!wifi->ssid[0]||
           meeting_sta_start(wifi->ssid,wifi->password)!=ESP_OK)atomic_store(&interrupted,true);
        while(!cancelled(NULL)&&!meeting_sta_has_ip()&&tick(NULL)-device.started_ms<60000)
            vTaskDelay(pdMS_TO_TICKS(50));
    }
    meeting_config_clear(wifi);free(wifi);
    meeting_service_probe("service before validation");
    int rc=valid?meeting_service_step(&device,&r,&result):MEETING_SERVICE_INVALID;
    meeting_service_probe("service after validation");
    if(meeting_sta_running()&&meeting_sta_stop()!=ESP_OK)rc=MEETING_SERVICE_UNCERTAIN;
    /* An ambiguous write also invalidates the in-memory destination. */
    if(rc||result.committed){
        meeting_destination_activate(0,NULL);
        atomic_store(&reload,true);
    }
    if(rc||!result.committed)status(BSP_LANG("连接失败", "Failed"),NULL);
    wipe_pending();
    atomic_store(&running,false);
}
static void validate_task(void *unused)
{
    (void)unused;
    validate_candidate();
    vTaskDelete(NULL);
}
bool meeting_service_run(void)
{
    if(!pending||atomic_load(&running))return false;
    atomic_store(&interrupted,false);
    atomic_store(&running,true);
    status(BSP_LANG("检查中", "Checking"),NULL);
    if(meeting_network_enabled()){
        if(meeting_network_submit_trial(validate_candidate))return true;
    }else if(xTaskCreate(validate_task,"service_trial",12288,NULL,4,NULL)==pdPASS)return true;
    (void)meeting_service_recover(&device);
    atomic_store(&running,false);wipe_pending();status(BSP_LANG("配置异常", "Check setup"),NULL);return false;
}
bool meeting_service_busy(void){return atomic_load(&running);}
bool meeting_service_cancel(void)
{
    atomic_store(&interrupted,true);
    if(meeting_service_busy())return false;
    if(pending&&(meeting_service_recover(&device)!=0))atomic_store(&reload,true);
    wipe_pending();meeting_service_disconnect();return true;
}
bool meeting_service_needs_reload(void){return atomic_exchange(&reload,false);}

/* 1 = no service ledger (continue legacy boot), 2 = explicitly unbound,
 * 0 = complete binding, negative = storage/clock fault. */
int meeting_service_restore(meeting_config *config,meeting_time_anchor *anchor,const meeting_clock_io *clock)
{
    meeting_service_device_context(&device);
    service_pointer p;
    int exists=service_read_pointer(&device,&p);
    if(exists==1){
        uint8_t migration_record[292];
        size_t size=sizeof migration_record;
        int mr=device.read(NULL,SERVICE_MIGRATION,migration_record,&size);
        if(!mr){
            if(meeting_migration_recover(&device))return -1;
            exists=service_read_pointer(&device,&p);
            if(exists)return -1;
        }else if(mr!=1)return -1;
    }
    if(exists==1){
        for(unsigned k=SERVICE_PREP;k<SERVICE_MIGRATION;k++){
            uint8_t b;size_t n=1;
            if(device.read(NULL,k,&b,&n)!=1)return -1;
        }
        return 1;
    }
    if(exists||meeting_service_recover(&device))return -1;
    uint8_t *raw=malloc(MEETING_SERVICE_PAYLOAD_MAX);
    if(!raw)return -1;
    size_t n=MEETING_SERVICE_PAYLOAD_MAX;
    meeting_service_result current;
    int rc=-1;
    if(meeting_service_active(&device,raw,&n,&current))goto done;
    if(current.legacy){meeting_destination_activate(current.generation,current.digest);rc=1;goto done;}
    if(!n){status(BSP_LANG("未配置", "Not set"),"");rc=2;goto done;}
    int64_t floor=0;
    if(clock->read_floor(clock->ctx,&floor)||floor<=0||(uint64_t)floor<current.floor||
       !meeting_service_parse(raw,n,meeting_ca_validate_pem,NULL,config,anchor->key.public_key)||
       !meeting_time_public_key_valid(NULL,&anchor->key)||
       digest(NULL,(const uint8_t *)config->origin,strlen(config->origin),anchor->origin_sha256))goto done;
    meeting_destination_activate(current.generation,current.digest);
    status(BSP_LANG("已确认", "Verified"),config->origin);rc=0;
done:
    if(rc<0)status(BSP_LANG("配置异常", "Check setup"),"");
    for(size_t i=0;i<MEETING_SERVICE_PAYLOAD_MAX;i++)((volatile uint8_t *)raw)[i]=0;
    free(raw);return rc;
}


void meeting_service_legacy_loaded(const char *origin)
{
    /* A v1/v2 machine can keep its original destination before enrollment.
     * Unknown recordings still require individual migration. */
    if(!meeting_destination_generation()){
        meeting_migration_source source;
        if(meeting_service_legacy_source(NULL,&source)){
            status(BSP_LANG("配置异常", "Check setup"),"");
            return;
        }
        meeting_destination_activate(1,source.digest);
    }
    status(BSP_LANG("已确认", "Verified"),origin);
}

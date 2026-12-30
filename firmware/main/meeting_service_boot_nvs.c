#include "meeting_service_boot.h"
#include "meeting_wifi_sha256.h"
#include "nvs.h"
#include <string.h>

static int legacy(void *ctx)
{
    (void)ctx;
    nvs_handle_t h;
    esp_err_t err=nvs_open("meeting_config",NVS_READONLY,&h);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 1;
    if(err!=ESP_OK)return -1;
    size_t n=0;
    err=nvs_get_blob(h,"active",NULL,&n);
    nvs_close(h);
    return err==ESP_ERR_NVS_NOT_FOUND?1:err==ESP_OK?0:-1;
}
/* Byte fields only, no ABI-dependent enum sizes or padding. */
_Static_assert(sizeof(meeting_first_log)==51+48*MEETING_FIRST_HISTORY,"first Wi-Fi journal layout");
typedef struct {uint8_t magic[4];meeting_first_log log;uint8_t checksum[32];} journal;
static int load(void *ctx,meeting_first_log *out)
{
    journal j;
    size_t n=sizeof(j);
    esp_err_t err=nvs_get_blob(*(nvs_handle_t *)ctx,"first",&j,&n);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 1;
    uint8_t checksum[32];
    if(err!=ESP_OK||n!=sizeof(j)||memcmp(j.magic,"MWF1",4)||
       !meeting_wifi_sha256(NULL,(const uint8_t *)&j,offsetof(journal,checksum),checksum)||
       memcmp(checksum,j.checksum,32))return -1;
    *out=j.log;
    return 0;
}
static bool save(void *ctx,const meeting_first_log *record)
{
    nvs_handle_t h=*(nvs_handle_t *)ctx;
    journal j={.magic={'M','W','F','1'},.log=*record};
    return meeting_wifi_sha256(NULL,(const uint8_t *)&j,offsetof(journal,checksum),j.checksum)&&
        nvs_set_blob(h,"first",&j,sizeof(j))==ESP_OK&&nvs_commit(h)==ESP_OK;
}
bool meeting_service_boot_nvs_bind(meeting_service_boot_context *b,void *handle,
                                  const meeting_wifi_slots_io *slots,const meeting_wifi_switch *txn)
{
    if(!b||!handle||!slots||!txn||!txn->recovered||txn->uncertain)return false;
    *b=(meeting_service_boot_context){.ctx=handle,.slots=*slots,.switch_present=txn->present,
        .load=load,.save=save,.legacy=legacy,.hash=meeting_wifi_sha256};
    return true;
}

#include "sdkconfig.h"
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
#include "meeting_wifi_slots_nvs.h"
#include "meeting_wifi_switch_nvs.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>

/* Called after mount but before any write to LittleFS. A missing record is
 * compatible with an older installation only if there is no new ID file. */
bool meeting_service_install_verified(void)
{
    nvs_handle_t h;
    esp_err_t err=nvs_open("meeting_init",NVS_READONLY,&h);
    uint8_t record[17],id[17];
    size_t n=sizeof(record);
    if(err==ESP_OK){
        err=nvs_get_blob(h,"record",record,&n);
        nvs_close(h);
    }
    if(err!=ESP_OK&&err!=ESP_ERR_NVS_NOT_FOUND)return false;
    FILE *f=fopen("/lfs/install.id","rb");
    if(!f)return errno==ENOENT&&err==ESP_ERR_NVS_NOT_FOUND;
    bool valid=err==ESP_OK&&n==sizeof(record)&&record[0]==2&&
        fread(id,1,sizeof(id),f)==16&&feof(f)&&!memcmp(id,record+1,16);
    return fclose(f)==0&&valid;
}

/* Distinguish a standalone first setup from the legacy service before
 * opening any anchor or clock namespace. Recovery never retries association. */
int meeting_service_boot_mode(void)
{
    nvs_handle_t h;
    esp_err_t err=nvs_open("meeting_wifi",NVS_READWRITE,&h);
    if(err!=ESP_OK)return MEETING_BOOT_FAULT;
    meeting_wifi_slots_io slots;
    meeting_switch_io io;
    meeting_wifi_switch txn;
    meeting_service_boot_context *b=calloc(1,sizeof(*b));
    int mode=MEETING_BOOT_FAULT;
    if(!b||!meeting_wifi_slots_nvs_bind(&h,&slots)||!meeting_wifi_switch_nvs_bind(&h,&io))goto done;
    meeting_wifi_switch_init(&txn,&io);
    if(meeting_wifi_switch_recover(&txn)!=MEETING_SWITCH_OK||
       !meeting_service_boot_nvs_bind(b,&h,&slots,&txn)||meeting_service_boot_restore(b)!=MEETING_BOOT_OK)goto done;
    if(b->blank)mode=MEETING_BOOT_OFFLINE;
    else if(b->log.status==19)mode=MEETING_BOOT_WIFI;
    else{
        int old=legacy(NULL);
        if(!old)mode=MEETING_BOOT_LEGACY;
        else if(old==1){
            /* Migrated Wi-Fi slots have no first-setup journal. Missing
             * legacy bytes alone cannot prove successful migration. */
            nvs_handle_t service;
            if(nvs_open("service",NVS_READONLY,&service)==ESP_OK){
                size_t n=0;
                if(nvs_get_blob(service,"active",NULL,&n)==ESP_OK&&n==232)
                    mode=MEETING_BOOT_WIFI;
                nvs_close(service);
            }
        }
    }
done:
    free(b);
    nvs_close(h);
    return mode;
}
#endif

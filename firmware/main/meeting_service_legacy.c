#include "meeting_service_legacy.h"
#include "meeting_service_slots.h"
#include "meeting_service_boot.h"
#include "meeting_ca.h"
#include "meeting_config_store.h"
#include "meeting_time_anchor_nvs.h"
#include "meeting_clock_nvs.h"
#include "meeting_management_credential_nvs.h"
#include "meeting_agent_mgmt.h"
#include "meeting_deletion_store.h"
#include "esp_mac.h"
#include "esp_flash.h"
#include "esp_flash_partitions.h"
#include "mbedtls/sha256.h"
#include "sdkconfig.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint32_t le32(const uint8_t *b)
{
    return b[0]|((uint32_t)b[1]<<8)|((uint32_t)b[2]<<16)|((uint32_t)b[3]<<24);
}

static bool physical_identity(meeting_migration_source *s,uint8_t *scratch)
{
    uint8_t mac[6];
    int entries=0;
    if(esp_efuse_mac_get_default(mac)!=ESP_OK || !meeting_agent_mgmt_device_id(mac,s->management_id) ||
       esp_flash_read(NULL,scratch,CONFIG_PARTITION_TABLE_OFFSET,3072)!=ESP_OK ||
       esp_partition_table_verify((const esp_partition_info_t *)scratch,false,&entries)!=ESP_OK ||
       entries!=4 || scratch[128]!=0xeb || scratch[129]!=0xeb ||
       mbedtls_sha256(scratch,3072,s->hardware,0)) return false;
    nvs_handle_t h;
    if(nvs_open("meeting_mgmt",NVS_READONLY,&h)!=ESP_OK) return false;
    meeting_mgmt_io io={0};
    meeting_mgmt_record record={0};
    bool ok=meeting_mgmt_nvs_bind(&h,&io) && meeting_mgmt_load(&io,&record)==MEETING_MGMT_OK &&
        record.state==MEETING_MGMT_ACTIVE && record.generation<=UINT32_MAX &&
        !memcmp(record.device_id,s->management_id,16);
    meeting_mgmt_clear(&record);
    nvs_close(h);
    return ok;
}

static bool binding(meeting_migration_source *s,uint8_t *scratch,meeting_config *config)
{
    /* The normal restore helper recommits the original record. This path
     * reads a fresh handle and never rewrites the source during migration. */
    nvs_handle_t h;
    if(nvs_open("meeting_config",NVS_READONLY,&h)!=ESP_OK) return false;
    size_t n=MEETING_CONFIG_RECORD_MAX;
    esp_err_t err=nvs_get_blob(h,"active",scratch,&n);
    nvs_close(h);
    if(err!=ESP_OK || n<=12 || n>MEETING_CONFIG_RECORD_MAX || memcmp(scratch,"MCP1",4) ||
       le32(scratch+4)!=n-12 || le32(scratch+8)!=service_record_crc(scratch+12,n-12) ||
       !meeting_config_parse_private(scratch+12,n-12,meeting_ca_validate_pem,NULL,config)) return false;
    s->version=config->device_id[0]?2:1;
    meeting_time_anchor_io io={0};
    meeting_time_anchor_session session={0};
    meeting_time_anchor a;
    if(nvs_open("meeting_timekey",NVS_READONLY,&h)!=ESP_OK) return false;
    uint8_t stable[132]={'M','S','L','1'};
    bool ok=!mbedtls_sha256((const uint8_t *)config->origin,strlen(config->origin),stable+4,0) &&
        meeting_time_anchor_nvs_bind(&h,&io) &&
        meeting_time_anchor_load(&session,&io,stable+4,meeting_time_public_key_valid,NULL,&a)==MEETING_ANCHOR_OK;
    nvs_close(h);
    if(!ok || mbedtls_sha256(a.key.public_key,65,s->anchor,0) ||
       mbedtls_sha256((const uint8_t *)config->device_token,strlen(config->device_token),s->credential,0))
        return false;
    /* Fixed-width binary digests. Exclude changing clocks, Wi-Fi and the
     * optional remote device ID that is backfilled for a v1 binding. */
    memcpy(stable+36,config->ca_sha256,32);
    memcpy(stable+68,s->anchor,32);
    memcpy(stable+100,s->credential,32);
    return !mbedtls_sha256(stable,sizeof(stable),s->digest,0);
}

typedef struct {nvs_handle_t h;uint32_t id;} deletion_reader;
static int read_deletion(void *ctx,unsigned slot,uint8_t out[MEETING_DELETION_SIZE])
{
    deletion_reader *reader=ctx;
    char key[12];
    if(snprintf(key,sizeof(key),"x%08lx%u",(unsigned long)reader->id,slot)!=10) return -1;
    size_t n=MEETING_DELETION_SIZE;
    esp_err_t err=nvs_get_blob(reader->h,key,out,&n);
    return err==ESP_ERR_NVS_NOT_FOUND?1:err==ESP_OK && n==MEETING_DELETION_SIZE?0:-1;
}
static bool pending_jobs(uint8_t digest[32])
{
    /* Existing dual-slot records remain authoritative and are not removed.
     * Hash outstanding operation IDs in stable file order, not slot order. */
    if(mbedtls_sha256((const uint8_t *)"MDP1",4,digest,0)) return false;
    uint32_t after=0;
    for(;;){
        deletion_reader reader;
        meeting_deletion_next_status rc=meeting_deletion_store_next(after,&reader.id);
        if(rc==MEETING_DELETION_NEXT_END) return true;
        if(rc!=MEETING_DELETION_NEXT_FOUND || reader.id<=after ||
           nvs_open("meeting_delete",NVS_READONLY,&reader.h)!=ESP_OK) return false;
        meeting_deletion_io io={.ctx=&reader,.read=read_deletion};
        meeting_deletion job;
        unsigned slot;
        meeting_deletion_status status=meeting_deletion_load(&io,&job,&slot);
        nvs_close(reader.h);
        if(status!=MEETING_DELETION_OK || job.file_id!=reader.id) return false;
        after=reader.id;
        if(job.legacy_local_only || job.empty_local_only || job.remote!=MEETING_DELETE_REMOTE_PENDING) continue;
        uint8_t entry[64];
        memcpy(entry,digest,32);
        memcpy(entry+32,job.operation_id,16);
        memcpy(entry+48,job.meeting_id,16);
        if(mbedtls_sha256(entry,sizeof(entry),digest,0)) return false;
    }
}

static int inspect(void *u,meeting_migration_source *out,meeting_legacy_public *fields)
{
    (void)u;
    if(!out || !meeting_service_install_verified()) return -1;
    nvs_handle_t h;
    esp_err_t err=nvs_open("meeting_init",NVS_READONLY,&h);
    if(err==ESP_OK) nvs_close(h);
    if(err!=ESP_ERR_NVS_NOT_FOUND || nvs_open("meeting_clock",NVS_READONLY,&h)!=ESP_OK) return -1;
    meeting_clock_io clock={0};
    int64_t floor=0;
    size_t n=0;
    bool ok=nvs_get_blob(h,"initial",NULL,&n)==ESP_ERR_NVS_NOT_FOUND &&
        meeting_clock_nvs_bind(&h,&clock) && !clock.read_floor(clock.ctx,&floor) &&
        floor>=1735689600LL && floor<=4102444800LL;
    nvs_close(h);
    if(!ok) return -1;
    meeting_migration_source s={.floor=(uint64_t)floor};
    uint8_t *scratch=malloc(MEETING_CONFIG_RECORD_MAX);
    meeting_config *config=calloc(1,sizeof(*config));
    ok=scratch && config && physical_identity(&s,scratch) && binding(&s,scratch,config) &&
       floor>=config->utc && pending_jobs(s.pending);
    if(ok && fields){
        *fields=(meeting_legacy_public){0};
        memcpy(fields->origin,config->origin,strlen(config->origin));
        memcpy(fields->device_id,config->device_id,strlen(config->device_id));
        memcpy(fields->ca,config->ca_sha256,32);
    }
    if(scratch) for(size_t i=0;i<MEETING_CONFIG_RECORD_MAX;i++) ((volatile uint8_t *)scratch)[i]=0;
    meeting_config_clear(config);
    free(config);
    free(scratch);
    if(ok) *out=s;
    return ok?0:-1;
}
int meeting_service_legacy_check(void *u,const uint8_t digest[32])
{
    meeting_migration_source source;
    return digest && !meeting_service_legacy_source(u,&source) && !memcmp(digest,source.digest,32)?0:-1;
}

int meeting_service_legacy_source(void *u,meeting_migration_source *out)
{
    return inspect(u,out,NULL);
}
int meeting_service_legacy_public(const uint8_t digest[32],meeting_legacy_public *out)
{
    meeting_migration_source source;
    return digest && out && !inspect(NULL,&source,out) && !memcmp(digest,source.digest,32)?0:-1;
}

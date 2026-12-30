#include "meeting_service_legacy.h"
#include "meeting_service_slots.h"
#include "meeting_clock_nvs.h"
#include "meeting_ca.h"
#include "meeting_time_anchor_nvs.h"
#include "meeting_deletion_store.h"
#include "meeting_management_credential_nvs.h"
#include "esp_flash.h"
#include "esp_flash_partitions.h"
#include "mbedtls/sha256.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static int scenario;
bool meeting_service_install_verified(void){return true;}
esp_err_t esp_partition_table_verify(const esp_partition_info_t *p,bool log,int *entries)
{(void)p;(void)log;*entries=4;return 0;}
static const char origin[]="https://unit.test";
void mbedtls_platform_zeroize(void *p,size_t n){memset(p,0,n);}
esp_err_t nvs_open(const char *name,int mode,nvs_handle_t *h)
{
    assert(mode==NVS_READONLY);
    if(!strcmp(name,"meeting_init") && scenario!=1) return ESP_ERR_NVS_NOT_FOUND;
    *h=1;
    return 0;
}
void nvs_close(nvs_handle_t h){assert(h==1);}
esp_err_t nvs_get_blob(nvs_handle_t h,const char *key,void *data,size_t *n)
{
    assert(h==1);
    if(!strcmp(key,"initial")) return scenario==2?ESP_OK:ESP_ERR_NVS_NOT_FOUND;
    if(!strcmp(key,"active")){
        uint8_t *b=data;
        assert(*n>=13);
        memcpy(b,"MCP1",4);
        memset(b+4,0,9);
        b[4]=1;
        uint32_t crc=service_record_crc(b+12,1);
        for(int i=0;i<4;i++) b[8+i]=(uint8_t)(crc>>(8*i));
        if(scenario==3) b[8]^=1;
        *n=13;
        return ESP_OK;
    }
    if(!strcmp(key,"x000000010") && scenario>=11){
        meeting_deletion job={.generation=1,.file_id=1,.meeting_id={1},.operation_id={2}};
        assert(*n>=MEETING_DELETION_SIZE && meeting_deletion_encode(&job,data));
        *n=MEETING_DELETION_SIZE;
        if(scenario==12) ((uint8_t *)data)[4]^=1;
        return ESP_OK;
    }
    return ESP_ERR_NVS_NOT_FOUND;
}
esp_err_t esp_efuse_mac_get_default(uint8_t *mac){memset(mac,3,6);return 0;}
esp_err_t esp_flash_read(void *chip,void *b,uint32_t off,uint32_t n)
{
    assert(!chip && off==0x8000 && n==3072);
    /* gen_esp32part.py on the recorder's partitions.csv. */
    static const uint8_t table[]={
        0xaa,0x50,0x01,0x02,0x00,0x90,0x00,0x00,0x00,0x60,0x00,0x00,0x6e,0x76,0x73,0x00,
        0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,
        0xaa,0x50,0x01,0x01,0x00,0xf0,0x00,0x00,0x00,0x10,0x00,0x00,0x70,0x68,0x79,0x5f,
        0x69,0x6e,0x69,0x74,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,
        0xaa,0x50,0x00,0x00,0x00,0x00,0x01,0x00,0x00,0x00,0x30,0x00,0x66,0x61,0x63,0x74,
        0x6f,0x72,0x79,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,
        0xaa,0x50,0x01,0x83,0x00,0x00,0x31,0x00,0x00,0x00,0x4f,0x00,0x73,0x74,0x6f,0x72,
        0x61,0x67,0x65,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,
        0xeb,0xeb,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff,
        0x7b,0x5b,0x35,0x50,0xec,0x48,0x6c,0xca,0x3c,0x45,0x6a,0x79,0x03,0x3f,0x28,0x7b,
    };
    memset(b,0xff,n);
    memcpy(b,table,sizeof(table));
    if(scenario==9) ((uint8_t *)b)[128]^=1;
    return 0;
}
bool meeting_ca_validate_pem(const char *pem,uint8_t hash[32],void *u)
{(void)pem;(void)hash;(void)u;return true;}
bool meeting_config_parse_private(const uint8_t *b,size_t n,meeting_ca_validate ca,void *u,meeting_config *out)
{
    (void)b;(void)u;
    assert(n==1 && ca==meeting_ca_validate_pem);
    strcpy(out->origin,origin);
    strcpy(out->device_token,"abcdefghijklmnopqrstuvwxyz012345");
    if(scenario==10) strcpy(out->device_id,"v2");
    memset(out->ca_sha256,7,32);
    out->utc=1800000000;
    return true;
}
void meeting_config_clear(meeting_config *c){memset(c,0,sizeof(*c));}
static int read_floor(void *u,int64_t *out){(void)u;*out=scenario==4?1799999999:1800000100;return scenario==5;}
bool meeting_clock_nvs_bind(nvs_handle_t *h,meeting_clock_io *io){(void)h;io->read_floor=read_floor;return true;}
bool meeting_time_public_key_valid(void *u,const meeting_time_public_key *k)
{(void)u;return k->public_key[0]==4;}
static int read_anchor(void *u,uint8_t *out)
{
    (void)u;
    meeting_time_anchor a={.key.public_key={4}};
    assert(!mbedtls_sha256((const uint8_t *)origin,strlen(origin),a.origin_sha256,0));
    if(scenario==6) a.origin_sha256[0]^=1;
    return meeting_time_anchor_encode(&a,out)?0:-1;
}
bool meeting_time_anchor_nvs_bind(nvs_handle_t *h,meeting_time_anchor_io *io)
{(void)h;io->read=read_anchor;return true;}
static int read_management(void *u,uint8_t *out)
{
    (void)u;
    meeting_mgmt_record r={.generation=1,.state=MEETING_MGMT_ACTIVE,.secret={1}};
    uint8_t mac[6];esp_efuse_mac_get_default(mac);
    memcpy(r.device_id,"MGM1",4);memcpy(r.device_id+4,mac,6);
    if(scenario==7)r.device_id[4]^=1;
    return meeting_mgmt_encode(&r,out)?0:-1;
}
bool meeting_mgmt_nvs_bind(nvs_handle_t *h,meeting_mgmt_io *io){(void)h;io->read=read_management;return true;}
meeting_deletion_next_status meeting_deletion_store_next(uint32_t after,uint32_t *out)
{
    if(scenario>=11 && !after){*out=1;return MEETING_DELETION_NEXT_FOUND;}
    return scenario==8?MEETING_DELETION_NEXT_ERROR:MEETING_DELETION_NEXT_END;
}
int main(void)
{
    meeting_migration_source src;
    assert(!meeting_service_legacy_source(NULL,&src));
    assert(src.version==1 && src.floor==1800000100);
    char hex[65];
    for(int i=0;i<32;i++) snprintf(hex+i*2,3,"%02x",src.digest[i]);
    assert(!strcmp(hex,"0f32003066b471acc72218135c9330fca184db04488dd600a946245ed46e860f"));
    for(int i=0;i<32;i++) snprintf(hex+i*2,3,"%02x",src.hardware[i]);
    assert(!strcmp(hex,"407e30b379963bed5277a983d6bf68d9d11911dcf1f25719ff20208ddf6e2425"));
    for(scenario=1;scenario<=9;scenario++){
        meeting_migration_source rejected;
        assert(meeting_service_legacy_source(NULL,&rejected));
    }
    scenario=10;
    assert(!meeting_service_legacy_check(NULL,src.digest));
    scenario=11;
    meeting_migration_source pending;
    assert(!meeting_service_legacy_source(NULL,&pending));
    assert(memcmp(src.pending,pending.pending,32) && !memcmp(src.digest,pending.digest,32));
    scenario=12;
    assert(meeting_service_legacy_source(NULL,&pending));
    src.digest[0]^=1;
    scenario=10;
    assert(meeting_service_legacy_check(NULL,src.digest));
    return 0;
}

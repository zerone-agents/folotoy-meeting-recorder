#include "meeting_service_nvs.h"
#include "nvs.h"

static const char *const keys[]={"active","prepare","slot0","slot1","migration"};

static int read_blob(void *unused,unsigned index,uint8_t *data,size_t *size)
{
    (void)unused;
    nvs_handle_t h;
    if(index>=5) return -1;
    esp_err_t err=nvs_open("service",NVS_READONLY,&h);
    if(err==ESP_ERR_NVS_NOT_FOUND) return 1;
    if(err!=ESP_OK) return -1;
    err=nvs_get_blob(h,keys[index],data,size);
    nvs_close(h);
    return err==ESP_OK?0:err==ESP_ERR_NVS_NOT_FOUND?1:-1;
}

static int write_blob(void *unused,unsigned index,const uint8_t *data,size_t size)
{
    (void)unused;
    nvs_handle_t h;
    if(index>=5 || nvs_open("service",NVS_READWRITE,&h)!=ESP_OK) return -1;
    esp_err_t err=size?nvs_set_blob(h,keys[index],data,size):nvs_erase_key(h,keys[index]);
    if(err==ESP_OK) err=nvs_commit(h);
    nvs_close(h);
    return err==ESP_OK?0:-1;
}

static size_t available(void *unused)
{
    (void)unused;
    nvs_stats_t stats;
    /* IDF 5.5 excludes a GC page from available_entries. Leave additional
     * slack for chunk fragmentation and namespace creation. */
    if(nvs_get_stats(NULL,&stats)!=ESP_OK || stats.available_entries<=8) return 0;
    return stats.available_entries-8;
}

void meeting_service_nvs_bind(meeting_service_ctx *ctx,size_t reserve_entries)
{
    ctx->read=read_blob;
    ctx->write=write_blob;
    ctx->available=available;
    ctx->reserve_entries=reserve_entries;
    ctx->storage=NULL;
}

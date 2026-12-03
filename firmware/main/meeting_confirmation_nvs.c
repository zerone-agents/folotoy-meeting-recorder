#include "meeting_confirmation_nvs.h"
#include <stdio.h>
#include <string.h>

static bool key_for(const meeting_confirmation_nvs *s,char key[10])
{
    return s && s->file_id && snprintf(key,10,"c%08lx",(unsigned long)s->file_id)==9;
}
static int read_slot(void *ctx,uint8_t *out,size_t capacity,size_t *length)
{
    meeting_confirmation_nvs *s=ctx;char key[10];size_t n=capacity;
    if(!out||!length||capacity<MEETING_CONFIRMATION_SIZE||!key_for(s,key))return -1;
    esp_err_t err=nvs_get_blob(s->handle,key,out,&n);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 1;
    if(err!=ESP_OK||n>capacity)return -1;
    *length=n;return 0;
}
static bool write_slot(void *ctx,const uint8_t *data,size_t length)
{
    meeting_confirmation_nvs *s=ctx;char key[10];
    return data&&length==MEETING_CONFIRMATION_SIZE&&key_for(s,key)&&nvs_set_blob(s->handle,key,data,length)==ESP_OK&&nvs_commit(s->handle)==ESP_OK;
}
bool meeting_confirmation_nvs_bind(meeting_confirmation_nvs *storage,meeting_confirmation_io *io)
{
    if(!storage||!storage->file_id||!io)return false;
    *io=(meeting_confirmation_io){.ctx=storage,.read=read_slot,.write_sync=write_slot};return true;
}

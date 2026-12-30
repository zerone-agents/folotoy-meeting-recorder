#include "meeting_clock_nvs.h"
#include <assert.h>
#include <string.h>
static unsigned char saved[16];static size_t saved_len;static int commit_fail,space_full;
static int cached,erases,fail_erase,writes;
esp_err_t nvs_open(const char *ns,int mode,nvs_handle_t *h)
{
    assert(!strcmp(ns,"phy")&&mode==NVS_READWRITE);
    *h=2;
    return ESP_OK;
}
void nvs_close(nvs_handle_t h){assert(h==2);}
esp_err_t nvs_erase_key(nvs_handle_t h,const char *key)
{
    assert(h==2&&!strcmp(key,"cal_data")&&cached);
    ++erases;
    if(fail_erase)return 99;
    cached=0;
    if(space_full==1)space_full=0;
    return ESP_OK;
}
esp_err_t nvs_get_blob(nvs_handle_t h,const char *key,void *out,size_t *len)
{
    if(h==2){
        assert(!strcmp(key,"cal_data")&&!out);
        *len=1900;
        return cached?ESP_OK:ESP_ERR_NVS_NOT_FOUND;
    }
    assert(h==1&&!strcmp(key,"floor"));if(!saved_len)return ESP_ERR_NVS_NOT_FOUND;
    if(*len<saved_len)return ESP_ERR_NVS_INVALID_LENGTH;memcpy(out,saved,saved_len);*len=saved_len;return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h,const char *key,const void *data,size_t len)
{
    (void)h;assert(!strcmp(key,"floor")&&len==sizeof(saved));
    ++writes;
    if(space_full)return ESP_ERR_NVS_NOT_ENOUGH_SPACE;
    memcpy(saved,data,len);saved_len=len;return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t h){(void)h;return commit_fail?99:ESP_OK;}
int main(void)
{
    nvs_handle_t handle=1;meeting_clock_io io;int64_t floor=0;
    assert(meeting_clock_nvs_bind(&handle,&io));assert(io.read_floor(io.ctx,&floor)==1);
    assert(io.commit_floor(io.ctx,1800000000));assert(io.read_floor(io.ctx,&floor)==0&&floor==1800000000);
    assert(!io.commit_floor(io.ctx,1799999999));
    space_full=1;
    assert(!io.commit_floor(io.ctx,1800000001));
    assert(io.read_floor(io.ctx,&floor)==0&&floor==1800000000);
    assert(!erases);
    cached=1;fail_erase=1;
    assert(!io.commit_floor(io.ctx,1800000001)&&cached&&erases==1);
    fail_erase=0;space_full=2;writes=0;
    assert(!io.commit_floor(io.ctx,1800000001)&&!cached&&writes==2);
    assert(io.read_floor(io.ctx,&floor)==0&&floor==1800000000);
    cached=1;space_full=1;writes=0;
    assert(io.commit_floor(io.ctx,1800000001));
    assert(io.read_floor(io.ctx,&floor)==0&&floor==1800000001);
    assert(!cached&&writes==2&&erases==3);
    commit_fail=1;assert(!io.commit_floor(io.ctx,1800000001));commit_fail=0;
    saved[5]^=1;assert(io.read_floor(io.ctx,&floor)==-1);assert(!io.commit_floor(io.ctx,1800000002));
    return 0;
}

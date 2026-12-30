#include "meeting_service_floor.h"
#include "meeting_clock_nvs.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint8_t blobs[2][256];
static size_t sizes[2];
static int fault, fail, writes;
static unsigned index_for(const char *key){return !strcmp(key,"floor")?0:1;}
esp_err_t nvs_open(const char *name,int mode,nvs_handle_t *out)
{
    (void)mode;assert(!strcmp(name,"meeting_clock"));*out=1;return ESP_OK;
}
void nvs_close(nvs_handle_t h){assert(h==1);}
esp_err_t nvs_get_blob(nvs_handle_t h,const char *key,void *out,size_t *len)
{
    assert(h==1);
    unsigned k=index_for(key);
    if(fault)return -1;
    if(!sizes[k])return ESP_ERR_NVS_NOT_FOUND;
    assert(*len>=sizes[k]);*len=sizes[k];memcpy(out,blobs[k],*len);return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h,const char *key,const void *data,size_t len)
{
    assert(h==1&&len<=sizeof(blobs[0]));
    unsigned k=index_for(key);memcpy(blobs[k],data,len);sizes[k]=len;
    return ++writes==fail?-1:ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t h){assert(h==1);return ESP_OK;}

static meeting_service_request request={
    .op=MEETING_SERVICE_AUTHORIZE,.permit={3},.attempt={.installation_id={1},.management_id={2},
    .management_generation=1,.action=MEETING_SERVICE_FIRST,.sequence=1,.id={4},.target={5},.issuance_id={6}}};
static bool provision(void)
{
    return meeting_service_floor_provision(request.attempt.installation_id,request.attempt.management_id,1,request.permit);
}
int main(void)
{
    const uint64_t t=1800000000;
    for(int i=1;i<=4;i++){
        sizes[0]=sizes[1]=0;writes=0;fail=i;
        assert(!meeting_service_permitted(&request));
        if(!provision())assert(i==1&&provision());
        assert(meeting_service_permitted(&request));
        meeting_service_request wrong=request;
        wrong.permit[1]++;
        assert(!meeting_service_permitted(&wrong));
        if(!meeting_service_floor_stage(&request,t))assert(i==2&&meeting_service_floor_stage(&request,t));
        assert(!sizes[0]);
        wrong=request;wrong.attempt.sequence++;
        assert(meeting_service_floor_finish(&wrong.attempt,true,t));
        assert(meeting_service_floor_finish(&request.attempt,true,t+1));
        if(meeting_service_floor_finish(&request.attempt,true,t)){
            assert(i>=3&&!meeting_service_floor_finish(&request.attempt,true,t));
        }
        assert(!meeting_service_permitted(&request)&&!provision());
        nvs_handle_t h=1;meeting_clock_io io;
        assert(meeting_clock_nvs_bind(&h,&io)&&io.commit_floor(&h,t+60));
        assert(!meeting_service_floor_finish(&request.attempt,true,t));
        int64_t got;assert(!io.read_floor(&h,&got)&&got==(int64_t)t+60);
        sizes[0]=0;
        assert(meeting_service_floor_finish(&request.attempt,true,t)&&!sizes[0]&&!provision());
    }
    sizes[0]=sizes[1]=0;fail=0;
    assert(provision()&&meeting_service_floor_stage(&request,t));
    assert(!meeting_service_floor_finish(&request.attempt,false,0));
    assert(!sizes[0]&&meeting_service_permitted(&request));
    fault=1;assert(!meeting_service_permitted(&request)&&!provision());fault=0;
    blobs[1][19]^=1;
    assert(!meeting_service_permitted(&request)&&!provision());
    puts("service floor: PASS");
}
esp_err_t nvs_erase_key(nvs_handle_t h,const char *key){(void)h;(void)key;assert(0);return -1;}

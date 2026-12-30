#include "meeting_service_floor.h"
#include "meeting_clock_nvs.h"
#include "sdkconfig.h"
#include <string.h>

enum { OPEN=1, STAGED=2, SEALED=3 };
/* One NVS blob consumes the permit and closes the journal atomically.
 * CRC detects accidental corruption, not rollback of an entire snapshot. */
typedef struct {
    uint8_t magic[4],state,installation[16],management[16],generation[8],permit[16];
    uint8_t sequence[8],operation[16],target[32],issuance[16],floor[8],checksum[4];
} journal;
static bool valid_epoch(uint64_t v){return v>=1735689600ULL&&v<=4102444800ULL;}
static bool nonzero(const uint8_t *p,size_t n){while(n--)if(*p++)return true;return false;}
static uint64_t get(const uint8_t *p,unsigned n){uint64_t v=0;while(n)v=(v<<8)|p[--n];return v;}
static void put(uint8_t *p,uint64_t v,unsigned n){while(n--){*p++=(uint8_t)v;v>>=8;}}
static uint32_t crc(const journal *j)
{
    const uint8_t *p=(const uint8_t *)j;
    uint32_t c=~0u;
    for(size_t i=0;i<offsetof(journal,checksum);i++){
        c^=p[i];
        for(unsigned k=0;k<8;k++)c=(c>>1)^(0xedb88320u&(0u-(c&1u)));
    }
    return ~c;
}
static int load(nvs_handle_t h,journal *j)
{
    size_t n=sizeof(*j);
    esp_err_t err=nvs_get_blob(h,"initial",j,&n);
    if(err==ESP_ERR_NVS_NOT_FOUND)return 1;
    if(err!=ESP_OK||n!=sizeof(*j)||memcmp(j->magic,"MFI1",4)||get(j->checksum,4)!=crc(j)||
       j->state<OPEN||j->state>SEALED||!nonzero(j->installation,16)||!nonzero(j->management,16)||
       !get(j->generation,8)||!nonzero(j->permit,16))return -1;
    return 0;
}
static bool save(nvs_handle_t h,journal *j)
{
    put(j->checksum,crc(j),4);
    journal check;
    return nvs_set_blob(h,"initial",j,sizeof(*j))==ESP_OK&&nvs_commit(h)==ESP_OK&&
           !load(h,&check)&&!memcmp(&check,j,sizeof(check));
}
static bool same_owner(const journal *j,const meeting_service_attempt *a)
{
    return a&&a->action==MEETING_SERVICE_FIRST&&a->generation==0&&a->sequence&&
           !nonzero(a->baseline,32)&&nonzero(a->id,16)&&nonzero(a->target,32)&&nonzero(a->issuance_id,16)&&
           !memcmp(j->installation,a->installation_id,16)&&!memcmp(j->management,a->management_id,16)&&
           get(j->generation,8)==a->management_generation;
}
static bool same_attempt(const journal *j,const meeting_service_attempt *a)
{
    return get(j->sequence,8)==a->sequence&&!memcmp(j->operation,a->id,16)&&
           !memcmp(j->target,a->target,32)&&!memcmp(j->issuance,a->issuance_id,16);
}
#if !defined(ESP_PLATFORM) || CONFIG_MEETING_AGENT_MGMT_PROVISION
bool meeting_service_floor_provision(const uint8_t installation[16],const uint8_t management[16],
                                     uint64_t generation,const uint8_t permit[16])
{
    nvs_handle_t h;
    if(!installation||!management||!generation||!permit||!nonzero(installation,16)||!nonzero(management,16)||
       !nonzero(permit,16)||nvs_open("meeting_clock",NVS_READWRITE,&h)!=ESP_OK)return false;
    journal j={.magic={'M','F','I','1'},.state=OPEN},previous;
    memcpy(j.installation,installation,16);memcpy(j.management,management,16);
    memcpy(j.permit,permit,16);put(j.generation,generation,8);put(j.checksum,crc(&j),4);
    meeting_clock_io io;int64_t floor;
    int state=load(h,&previous);
    bool ok=meeting_clock_nvs_bind(&h,&io)&&io.read_floor(&h,&floor)==1&&
        (state==1?save(h,&j):state==0&&!memcmp(&previous,&j,sizeof(j)));
    nvs_close(h);
    return ok;
}
#endif

static bool check(const meeting_service_request *r,uint64_t stage)
{
    nvs_handle_t h;
    if(!r||nvs_open("meeting_clock",stage?NVS_READWRITE:NVS_READONLY,&h)!=ESP_OK)return false;
    journal j;meeting_clock_io io;int64_t floor;
    const meeting_service_attempt *a=&r->attempt;
    bool ok=!load(h,&j)&&same_owner(&j,a)&&!memcmp(j.permit,r->permit,16)&&
        meeting_clock_nvs_bind(&h,&io)&&io.read_floor(&h,&floor)==1&&
        (j.state==OPEN||(j.state==STAGED&&same_attempt(&j,a)&&(!stage||get(j.floor,8)==stage)));
    if(ok&&stage&&j.state==OPEN){
        j.state=STAGED;put(j.floor,stage,8);put(j.sequence,a->sequence,8);
        memcpy(j.operation,a->id,16);memcpy(j.target,a->target,32);memcpy(j.issuance,a->issuance_id,16);
        ok=save(h,&j);
    }
    nvs_close(h);
    return ok;
}
bool meeting_service_permitted(const meeting_service_request *r){return check(r,0);}
bool meeting_service_floor_stage(const meeting_service_request *r,uint64_t floor)
{
    return r&&r->op==MEETING_SERVICE_AUTHORIZE&&valid_epoch(floor)&&check(r,floor);
}
int meeting_service_floor_finish(const meeting_service_attempt *a,bool committed,uint64_t floor)
{
    nvs_handle_t h;
    if(nvs_open("meeting_clock",NVS_READWRITE,&h)!=ESP_OK)return MEETING_SERVICE_UNCERTAIN;
    journal j;meeting_clock_io io;int64_t current=0;
    int result=MEETING_SERVICE_UNCERTAIN;
    if(load(h,&j)||!same_owner(&j,a)||!meeting_clock_nvs_bind(&h,&io))goto done;
    int status=io.read_floor(&h,&current);
    if(!committed){
        if(status!=1||floor||j.state==SEALED)goto done;
        if(j.state==STAGED){
            if(!same_attempt(&j,a))goto done;
            j.state=OPEN;
            memset((uint8_t *)&j+offsetof(journal,sequence),0,sizeof(j)-offsetof(journal,sequence));
            if(!save(h,&j))goto done;
        }
    }else{
        if(j.state==OPEN||!same_attempt(&j,a)||get(j.floor,8)!=floor||!valid_epoch(floor)||
           (status!=0&&status!=1)||(!status&&!valid_epoch((uint64_t)current)))goto done;
        if(j.state==SEALED){
            if(status||current<(int64_t)floor)goto done;
        }else{
            if((status==1||current<(int64_t)floor)&&!io.commit_floor(&h,(int64_t)floor))goto done;
            if(io.read_floor(&h,&current)||current<(int64_t)floor)goto done;
            j.state=SEALED;
            if(!save(h,&j))goto done;
        }
    }
    result=MEETING_SERVICE_OK;
done:
    nvs_close(h);
    return result;
}

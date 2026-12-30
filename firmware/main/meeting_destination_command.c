#include "meeting_destination_command.h"
#include "meeting_destination.h"
#include "meeting_service_device.h"
#include "meeting_service_slots.h"
#include "meeting_management_credential_nvs.h"
#include "meeting_runtime.h"
#include "sc_store.h"
#include "freertos/task.h"
#include <string.h>

/* MDC1 requests use a fixed-width authenticated frame. The 109 byte reply
 * reuses the MSR1 transport envelope, with a fresh nonce and 88 data bytes. */
enum { LIST=1, DETAIL, MIGRATE, NEXT_PROOF, STAGE, SETTLE };
enum { OP=4, NONCE=5, INSTALL=21, MANAGEMENT=37, KEY_GENERATION=53, GENERATION=57,
       DIGEST=65, ID=97, SOURCE=101, RECORDING=109, UPLOAD=125, HASH=141,
       ATTEMPT=173, PREP_NONCE=189, COMMAND_SIZE=205 };

static uint64_t get(const uint8_t *p,unsigned n)
{
    uint64_t v=0;
    while(n)v=(v<<8)|p[--n];
    return v;
}
static void put(uint8_t *p,uint64_t v,unsigned n)
{
    while(n--){*p++=(uint8_t)v;v>>=8;}
}
static bool any(const uint8_t *p,unsigned n)
{
    while(n--)if(*p++)return true;
    return false;
}
static bool handed(void *ctx,const meeting_destination_record *r)
{
    const meeting_service_request *request=ctx;
    return !memcmp(request->attempt.baseline,r->target,32)&&
           meeting_destination_staged(r,request->attempt.id);
}
bool meeting_destination_ready(const meeting_service_request *request)
{
    return request&&meeting_destination_handoff(request->attempt.generation,handed,(void *)request);
}

static bool authorized(const uint8_t *b,meeting_pairing_token t)
{
    nvs_handle_t h;
    if(nvs_open("meeting_mgmt",NVS_READONLY,&h)!=ESP_OK)return false;
    meeting_mgmt_io io;
    meeting_mgmt_record key={0};
    bool ok=meeting_mgmt_nvs_bind(&h,&io)&&meeting_mgmt_load(&io,&key)==MEETING_MGMT_OK&&
        key.state==MEETING_MGMT_ACTIVE&&key.generation==get(b+KEY_GENERATION,4)&&
        !memcmp(key.device_id,b+MANAGEMENT,16);
    meeting_mgmt_clear(&key);
    nvs_close(h);
    return ok&&meeting_pairing_ble_session_valid(t);
}

typedef struct { uint32_t after; meeting_destination_record next; } cursor;
static bool select_next(void *ctx,const meeting_destination_record *r)
{
    cursor *c=ctx;
    if(r->file_id>c->after&&(!c->next.file_id||c->next.file_id>r->file_id))c->next=*r;
    return true;
}
typedef struct { meeting_pairing_token token; unsigned checks; } scan_token;
static bool cancelled(void *ctx)
{
    /* Hashing a long recording must periodically allow the idle task to run. */
    scan_token *s=ctx;
    if((++s->checks&255u)==0)vTaskDelay(1);
    return !meeting_pairing_ble_session_valid(s->token);
}
static int recording(const uint8_t *b,meeting_pairing_token token,uint8_t *out)
{
    uint32_t id=(uint32_t)get(b+ID,4);
    if(b[OP]==LIST){
        sc_file_entry_t entry;
        if(id>=SC_STORE_MAX_FILES||!sc_store_list_range(id,&entry,1))return 20;
        id=entry.file_id;
        put(out+12,entry.size,8);
    }
    meeting_destination_record r;
    bool known=meeting_destination_read(id,&r);
    uint64_t source=known?r.source:UINT64_MAX;
    put(out,id,4);
    put(out+4,source,8);
    bool present=false;
    int64_t epoch=0;
    uint8_t trust=0;
    if(sc_store_record_time(id,&present,&epoch,&trust)&&present&&epoch>0)put(out+20,(uint64_t)epoch,8);
    out[76]=!known||any(r.projection,32);
    if(known)memcpy(out+28,r.recording,16);
    if(b[OP]==LIST)return 19;
    FILE *file=sc_store_upload_acquire(id);
    if(!file)return 23;
    scan_token scan={.token=token};
    meeting_snapshot snap;
    bool ok=sc_store_prepare_snapshot(id,&snap,cancelled,&scan)==ESP_OK&&
        (!known||!memcmp(snap.meeting_id,r.recording,16));
    if(ok&&b[OP]==MIGRATE){
        ok=source==get(b+SOURCE,8)&&!memcmp(b+RECORDING,snap.meeting_id,16)&&
            !memcmp(b+HASH,snap.source_sha256,32)&&authorized(b,token)&&
            meeting_destination_migrate(id,&snap,source,get(b+GENERATION,8),b+DIGEST,b+UPLOAD);
    }
    if(sc_store_upload_release(file)!=ESP_OK||!ok)return 23;
    put(out+12,snap.valid_end,8);
    memcpy(out+28,snap.meeting_id,16);
    memcpy(out+44,snap.source_sha256,32);
    return 19;
}

static int handle(meeting_service_ctx *ctx,const uint8_t *b,meeting_pairing_token t,uint8_t *out)
{
    service_pointer p;
    uint64_t generation=get(b+GENERATION,8);
    uint32_t id=(uint32_t)get(b+ID,4);
    if(service_read_pointer(ctx,&p)||!p.acked||p.generation!=generation||
       memcmp(p.digest,b+DIGEST,32)||memcmp(p.last.installation_id,b+INSTALL,16)||
       memcmp(p.last.management_id,b+MANAGEMENT,16)||p.last.management_generation!=get(b+KEY_GENERATION,4)||
       (p.migrated&&(!ctx->registered||!ctx->registered(ctx,b+INSTALL,p.last.management_generation)))||
       !authorized(b,t))return 23;
    meeting_service_request prep;
    int state=service_read_prep(ctx,&prep);
    if(b[OP]==STAGE){
        meeting_destination_record r;
        if(state||memcmp(prep.attempt.id,b+ATTEMPT,16)||memcmp(prep.session,b+PREP_NONCE,16)||
           prep.attempt.generation!=generation||memcmp(prep.attempt.baseline,p.digest,32)||
           (prep.attempt.action!=MEETING_SERVICE_CLEAR&&prep.attempt.action!=MEETING_SERVICE_SWITCH)||
           !meeting_destination_read(id,&r)||r.complete||r.generation!=generation||
           memcmp(r.target,p.digest,32)||memcmp(r.recording,b+RECORDING,16)||
           memcmp(r.upload,b+UPLOAD,16)||!any(r.projection,32)||memcmp(r.projection,b+HASH,32)||
           !authorized(b,t)||!meeting_destination_stage(&r,b+ATTEMPT))return 23;
        return 19;
    }
    if(state!=1)return 23;
    if(b[OP]==SETTLE){
        uint64_t old=get(b+SOURCE,8);
        return id&&old&&old<generation&&authorized(b,t)&&
            meeting_destination_settle(id,old,b+RECORDING,b+UPLOAD,b+HASH,b+ATTEMPT)?19:23;
    }
    if(b[OP]==NEXT_PROOF){
        cursor c={.after=id};
        if(!meeting_destination_handoff(generation,select_next,&c))return 23;
        if(!c.next.file_id)return 20;
        put(out,c.next.file_id,4);
        memcpy(out+4,c.next.recording,16);
        memcpy(out+20,c.next.upload,16);
        memcpy(out+36,c.next.projection,32);
        return 19;
    }
    if(b[OP]>=LIST&&b[OP]<=MIGRATE)return recording(b,t,out);
    return 23;
}
bool meeting_destination_receive(meeting_config_ble_inbox *box,meeting_pairing_token t,uint8_t *data,size_t n)
{
    if(!box||!data||n!=COMMAND_SIZE||memcmp(data,"MDC1",4)||!any(data+NONCE,16)||
       !meeting_pairing_ble_session_valid(t))return false;
    uint8_t reply[MEETING_SERVICE_RECEIPT_SIZE]={'M','S','R','1',23};
    memcpy(reply+5,data+NONCE,16);
    meeting_service_ctx ctx;
    meeting_service_device_context(&ctx);
    if(!meeting_service_busy()&&meeting_runtime_maintenance_acquire()){
        if(!ctx.lock(ctx.user)){
            reply[4]=(uint8_t)handle(&ctx,data,t,reply+21);
            ctx.unlock(ctx.user);
        }
        if(!meeting_runtime_maintenance_release())reply[4]=23;
    }
    return meeting_pairing_ble_session_valid(t)&&meeting_config_ble_reply(box,t,reply,sizeof(reply));
}

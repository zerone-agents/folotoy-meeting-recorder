#include "meeting_service_boot.h"
#include <string.h>

static void wipe(void *v,size_t n){volatile uint8_t *p=v;while(n--)*p++=0;}
static bool nonzero(const uint8_t *v,size_t n){while(n--)if(*v++)return true;return false;}
static bool persist(meeting_service_boot_context *b)
{
    meeting_first_log check;
    if(!b->save(b->ctx,&b->log)||b->load(b->ctx,&check)!=0||memcmp(&check,&b->log,sizeof(check))){
        b->ready=false;
        return false;
    }
    return true;
}
static bool matches(meeting_service_boot_context *b,const meeting_wifi_slot *slot)
{
    if(slot->generation!=1||memcmp(slot->request_id,b->log.request.id,16)||
       memcmp(slot->digest,b->log.request.digest,32))return false;
    meeting_wifi_command c={.kind=MEETING_WIFI_COMMAND_FIRST};
    memcpy(c.operation_id,slot->request_id,16);
    memcpy(c.ssid,slot->ssid,sizeof(c.ssid));
    memcpy(c.password,slot->password,sizeof(c.password));
    uint8_t digest[32];
    bool ok=meeting_wifi_command_digest(&c,b->hash,b->ctx,digest)&&!memcmp(digest,slot->digest,32);
    meeting_wifi_command_clear(&c);
    return ok;
}
static bool restore(meeting_service_boot_context *b,meeting_wifi_slot *slot)
{
    meeting_wifi_slots_io *io=&b->slots;
    meeting_wifi_pointer ptr={0};
    int p=io->read_pointer(io->ctx,&ptr),l=b->load(b->ctx,&b->log);
    if((p!=0&&p!=1)||(l!=0&&l!=1))return false;
    if(l==1)memset(&b->log,0,sizeof(b->log));
    else if((b->log.status!=17&&b->log.status!=19&&b->log.status!=20)||
            b->log.count>MEETING_FIRST_HISTORY||b->log.acknowledged>1||
            (b->log.status==17&&b->log.acknowledged)||!nonzero(b->log.request.id,16)||
            !nonzero(b->log.request.digest,32))return false;
    for(unsigned i=0;i<b->log.count;i++){
        if(!nonzero(b->log.failed[i].id,16)||!nonzero(b->log.failed[i].digest,32)||
           !memcmp(b->log.failed[i].id,b->log.request.id,16))return false;
        for(unsigned j=0;j<i;j++)if(!memcmp(b->log.failed[i].id,b->log.failed[j].id,16))return false;
    }
    if(!p){
        if(ptr.slot>1||!ptr.generation||io->read_slot(io->ctx,ptr.slot,slot)!=0||
           ptr.generation!=slot->generation||!slot->ssid[0])return false;
        if(l==1)return true; /* Existing installation, handled by ordinary restore. */
        if(b->log.status==20)return false;
        if(ptr.generation==1&&(ptr.slot||!matches(b,slot)))return false;
        if(b->log.status==19)return true;
        if(ptr.generation!=1||b->switch_present||b->legacy(b->ctx)!=1||io->read_slot(io->ctx,1,slot)!=1)return false;
        b->log.status=19;
        return persist(b);
    }
    if(b->switch_present||b->log.status==19||io->read_slot(io->ctx,1,slot)!=1)return false;
    int legacy=b->legacy(b->ctx),s=io->read_slot(io->ctx,0,slot);
    if(legacy==0&&l==1)return s==1; /* Explicit migration will validate the legacy record. */
    if(legacy!=1)return false;
    if(s==0&&b->log.status==17&&matches(b,slot)){
        if(!io->erase_slot(io->ctx,0))return false;
        s=io->read_slot(io->ctx,0,slot);
    }
    if(s!=1)return false;
    if(b->log.status==17){
        b->log.status=20;
        if(!persist(b))return false;
    }
    b->blank=true;
    return true;
}
int meeting_service_boot_restore(meeting_service_boot_context *b)
{
    if(!b||b->pending||!b->slots.read_pointer||!b->slots.read_slot||!b->slots.erase_slot||
       !b->slots.write_pointer||!b->slots.write_slot||!b->load||!b->save||!b->legacy||!b->hash)
        return MEETING_BOOT_REJECTED;
    meeting_wifi_slot slot={0};
    b->blank=false;
    b->ready=restore(b,&slot);
    wipe(&slot,sizeof(slot));
    return b->ready?MEETING_BOOT_OK:MEETING_BOOT_STORAGE;
}
static uint8_t history(const meeting_first_log *log,const uint8_t id[16])
{
    if(log->status&&!memcmp(log->request.id,id,16))return log->status;
    for(unsigned i=0;i<log->count;i++)if(!memcmp(log->failed[i].id,id,16))return 20;
    return 0;
}
int meeting_wifi_first_apply(meeting_service_boot_context *b,const meeting_wifi_command *c)
{
    if(!b||!c||c->kind!=MEETING_WIFI_COMMAND_FIRST||!b->ready||b->pending||
       meeting_service_boot_restore(b)||!b->blank||history(&b->log,c->operation_id)||
       (b->log.status&&(!b->log.acknowledged||b->log.count>=MEETING_FIRST_HISTORY))||
       !meeting_wifi_command_to_slot(c,1,b->hash,b->ctx,&b->candidate))return MEETING_BOOT_REJECTED;
    if(b->log.status)b->log.failed[b->log.count++]=b->log.request;
    memcpy(b->log.request.id,c->operation_id,16);
    memcpy(b->log.request.digest,b->candidate.digest,32);
    b->log.status=17;
    b->log.acknowledged=0;
    if(!persist(b)){wipe(&b->candidate,sizeof(b->candidate));return MEETING_BOOT_STORAGE;}
    b->trial=(meeting_wifi_trial){0};
    b->pending=true;
    return MEETING_BOOT_OK;
}
static bool commit(meeting_service_boot_context *b)
{
    meeting_wifi_slots_io *io=&b->slots;
    meeting_wifi_slot slot={0};
    meeting_wifi_pointer ptr={0,1},check;
    bool ok=b->legacy(b->ctx)==1&&io->read_pointer(io->ctx,&check)==1&&
        io->read_slot(io->ctx,1,&slot)==1&&io->read_slot(io->ctx,0,&slot)==1&&
        io->write_slot(io->ctx,0,&b->candidate)&&io->read_slot(io->ctx,0,&slot)==0&&matches(b,&slot)&&
        io->write_pointer(io->ctx,&ptr)&&io->read_pointer(io->ctx,&check)==0&&!check.slot&&check.generation==1;
    wipe(&slot,sizeof(slot));
    return ok;
}
static meeting_wifi_operation_result finish(meeting_service_boot_context *b,meeting_trial_result r)
{
    if(r==MEETING_TRIAL_RUNNING)return MEETING_OP_RUNNING;
    b->pending=false;
    bool connected=r==MEETING_TRIAL_CONNECTED;
    if(connected)r=meeting_wifi_trial_poll(&b->trial,0,true);
    bool ok=r!=MEETING_TRIAL_STOP_FAILED&&(!connected||commit(b));
    wipe(&b->candidate,sizeof(b->candidate));
    if(!ok){b->ready=false;return r==MEETING_TRIAL_STOP_FAILED?MEETING_OP_RADIO_ERROR:MEETING_OP_STORAGE_ERROR;}
    b->log.status=connected?19:20;
    if(!persist(b))return MEETING_OP_STORAGE_ERROR;
    b->blank=!connected;
    return connected?MEETING_OP_COMPLETE:MEETING_OP_ROLLED_BACK;
}
meeting_wifi_operation_result meeting_wifi_first_start(meeting_service_boot_context *b,const meeting_wifi_trial_io *io,uint64_t now)
{
    if(!b||!b->pending||b->trial.state!=MEETING_TRIAL_IDLE)return MEETING_OP_STORAGE_ERROR;
    return finish(b,meeting_wifi_trial_start(&b->trial,io,b->candidate.ssid,b->candidate.password,now,60000));
}
meeting_wifi_operation_result meeting_wifi_first_poll(meeting_service_boot_context *b,uint64_t now,bool record)
{
    if(!b||!b->pending||b->trial.state!=MEETING_TRIAL_RUNNING)return MEETING_OP_STORAGE_ERROR;
    return finish(b,meeting_wifi_trial_poll(&b->trial,now,record));
}
uint8_t meeting_wifi_first_dispatch(meeting_wifi_operation *o,const meeting_wifi_command *c)
{
    meeting_service_boot_context *b=o?o->first:NULL;
    if(!b||!c||!b->ready)return 23;
    if(c->kind==MEETING_WIFI_COMMAND_DISCOVER)return b->blank?25:26;
    uint8_t result=history(&b->log,c->operation_id);
    if(result){
        if(c->kind==MEETING_WIFI_COMMAND_ACK){
            if(result==17)return 23;
            if(!memcmp(c->operation_id,b->log.request.id,16)&&!b->log.acknowledged){
                b->log.acknowledged=1;
                if(!persist(b))return 23;
            }
            return 24;
        }
        if(c->kind==MEETING_WIFI_COMMAND_FIRST){
            const uint8_t *expected=b->log.request.digest;
            for(unsigned i=0;i<b->log.count;i++)
                if(!memcmp(c->operation_id,b->log.failed[i].id,16))expected=b->log.failed[i].digest;
            uint8_t digest[32];
            if(!meeting_wifi_command_digest(c,b->hash,b->ctx,digest)||memcmp(digest,expected,32))return 23;
        }
        return c->kind==MEETING_WIFI_COMMAND_SWITCH?23:result;
    }
    if(c->kind==MEETING_WIFI_COMMAND_FIRST){
        if(o->state!=MEETING_OP_IDLE||meeting_wifi_first_apply(b,c))return 23;
        o->state=MEETING_OP_READY;o->generation=1;o->request=b->log.request;
        return 17;
    }
    if(c->kind==MEETING_WIFI_COMMAND_SWITCH&&(b->blank||(b->log.status&&!b->log.acknowledged)))return 23;
    return b->blank?22:0;
}

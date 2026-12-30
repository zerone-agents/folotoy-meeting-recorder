#include "meeting_service_slots.h"
#include "meeting_service_budget.h"
#include <string.h>

/* Includes the blob index, chunk headers, and spill across page boundaries.
 * Keep room for both terminal and ACK writes even before a candidate exists. */
enum { PREP_COST=11, CLOSE_COST=24, TIMEOUT_MS=60000 };

static bool enter(meeting_service_ctx *c)
{
    return c && c->lock && c->unlock && c->read && c->write && c->available &&
           c->digest && c->guard && c->finish && c->now_ms && c->random && c->validate &&
           !c->lock(c->user);
}
static bool room(meeting_service_ctx *c,size_t cost)
{
    return !meeting_service_budget_check(c->available(c->storage),cost,c->reserve_entries);
}
static bool zero(const uint8_t *b,size_t n)
{
    while(n--) if(*b++) return false;
    return true;
}
static bool absent(meeting_service_ctx *c,unsigned key)
{
    uint8_t b;
    size_t n=1;
    return c->read(c->storage,key,&b,&n)==1;
}
static bool identity(const service_pointer *p,const meeting_service_attempt *a)
{
    return p->last.management_generation==a->management_generation &&
        !memcmp(p->last.installation_id,a->installation_id,16) &&
        !memcmp(p->last.management_id,a->management_id,16);
}
static bool next(const service_pointer *p,const meeting_service_attempt *a)
{
    if(!identity(p,a) || !p->acked || !a->sequence || a->sequence!=p->last.sequence+1 ||
       a->generation!=p->generation || p->generation==UINT64_MAX ||
       memcmp(a->baseline,p->digest,32) || zero(a->id,16) || zero(a->target,32) ||
       !memcmp(a->id,p->last.id,16) ||
       (a->action==MEETING_SERVICE_CLEAR)!=zero(a->issuance_id,16)) return false;
    switch(p->state){
    case SERVICE_BLANK: return a->action==MEETING_SERVICE_FIRST;
    case SERVICE_EMPTY: return a->action==MEETING_SERVICE_REBIND;
    default: return a->action==MEETING_SERVICE_SWITCH || a->action==MEETING_SERVICE_CLEAR;
    }
}
static int active(meeting_service_ctx *c,service_pointer *p,uint8_t *payload,size_t *size)
{
    if(service_read_pointer(c,p)) return -1;
    if(p->state==SERVICE_BOUND || p->state==SERVICE_EMPTY)
        return service_check_slot(c,p->slot,p->generation,p->active_id,p->digest,
                                  p->state==SERVICE_EMPTY,payload,size);
    if(!absent(c,SERVICE_SLOT0)) return -1;
    if(size) *size=0;
    if(p->state==SERVICE_LEGACY) return c->legacy?c->legacy(c->user,p->digest):-1;
    return p->generation || p->floor || !zero(p->digest,32)?-1:0;
}
static void describe(const service_pointer *p,meeting_service_result *v)
{
    v->closed=p->last.sequence;
    v->generation=p->generation;
    v->floor=p->floor;
    v->legacy=p->state==SERVICE_LEGACY;
    memcpy(v->digest,p->digest,32);
}
int meeting_service_active(meeting_service_ctx *c,uint8_t *payload,size_t *size,meeting_service_result *v)
{
    if(!size || !v || !enter(c)) return MEETING_SERVICE_INVALID;
    service_pointer p;
    *v=(meeting_service_result){0};
    int rc=active(c,&p,payload,size);
    if(!rc) describe(&p,v);
    c->unlock(c->user);
    return rc?MEETING_SERVICE_UNCERTAIN:0;
}

int meeting_service_initialize(meeting_service_ctx *c,const uint8_t installation[16],
    const uint8_t management[16],uint64_t generation,const uint8_t *digest,uint64_t floor)
{
    if(!installation || !management || zero(installation,16) || zero(management,16) ||
       !generation || generation>UINT32_MAX || (!!digest!=!!floor) || !enter(c)) return MEETING_SERVICE_INVALID;
    service_pointer p={.acked=true,.floor=floor};
    int rc=MEETING_SERVICE_UNCERTAIN;
    for(unsigned i=0;i<=SERVICE_SLOT1;i++) if(!absent(c,i)) goto done;
    if(c->migration && !absent(c,SERVICE_MIGRATION)) goto done;
    if(digest){
        if(zero(digest,32) || !c->legacy || c->legacy(c->user,digest)) goto done;
        p.state=SERVICE_LEGACY;
        p.generation=1;
        memcpy(p.digest,digest,32);
    }
    p.last.management_generation=generation;
    memcpy(p.last.installation_id,installation,16);
    memcpy(p.last.management_id,management,16);
    if(room(c,CLOSE_COST) && !service_write_pointer(c,&p)) rc=0;
done:
    c->unlock(c->user);
    return rc;
}

/* A retired slot can be removed only when the last commit explains it and
 * no restoration or old-server cleanup still depends on it. */
static int spare(meeting_service_ctx *c,const service_pointer *p,bool reclaim)
{
    unsigned slot=p->slot^1;
    if(absent(c,SERVICE_SLOT0+slot)) return 0;
    if(!p->committed || p->generation<2 ||
       service_check_slot(c,slot,p->generation-1,NULL,p->last.baseline,
                          p->last.action==MEETING_SERVICE_REBIND,NULL,NULL)) return -1;
    if(!reclaim) return 0;
    if(!c->retire || c->retire(c->user,slot,p->generation-1)) return -1;
    return service_erase(c,SERVICE_SLOT0+slot);
}

static int cleanup(meeting_service_ctx *c,const service_pointer *p,bool prepared)
{
    const meeting_service_attempt *a=&p->last;
    if(!p->committed && prepared){
        unsigned slot=p->slot^1;
        int rc=service_check_slot(c,slot,p->generation+1,a->id,a->target,
                                  a->action==MEETING_SERVICE_CLEAR,NULL,NULL);
        if(rc<0 || (!rc && service_erase(c,SERVICE_SLOT0+slot))) return -1;
    }
    if(!p->acked && c->finish(c->user,a,p->committed,p->floor)) return -1;
    return prepared?service_erase(c,SERVICE_PREP):0;
}

/* One atomic blob is both the activation pointer and terminal proof. A
 * second write is never needed to determine whether activation occurred. */
static int close_attempt(meeting_service_ctx *c,service_pointer *p,const meeting_service_attempt *a,
                         bool commit,uint64_t floor,bool prepared)
{
    if(prepared && !commit){
        int rc=service_check_slot(c,p->slot^1,p->generation+1,a->id,a->target,
                                  a->action==MEETING_SERVICE_CLEAR,NULL,NULL);
        if(rc<0) return MEETING_SERVICE_UNCERTAIN;
    }
    memset(c->live_challenge,0,16);
    p->last=*a;
    p->committed=commit;
    p->acked=false;
    if(commit){
        p->generation++;
        p->slot^=1;
        p->state=a->action==MEETING_SERVICE_CLEAR?SERVICE_EMPTY:SERVICE_BOUND;
        p->floor=floor;
        memcpy(p->digest,a->target,32);
        memcpy(p->active_id,a->id,16);
    }
    if(service_write_pointer(c,p) || cleanup(c,p,prepared)) return MEETING_SERVICE_UNCERTAIN;
    return 0;
}
static bool fresh(meeting_service_ctx *c,const meeting_service_request *prep,const meeting_service_request *r)
{
    return !zero(c->live_challenge,16) && !memcmp(c->live_challenge,prep->challenge,16) &&
           !memcmp(prep->session,r->session,16) && c->now_ms(c->user)-c->started_ms<TIMEOUT_MS;
}
static int pending(meeting_service_result *v,const meeting_service_request *prep)
{
    v->status=MEETING_SERVICE_PENDING;
    memcpy(v->challenge,prep->challenge,16);
    return 0;
}
static int terminal(meeting_service_result *v,const service_pointer *p)
{
    describe(p,v);
    v->committed=p->committed;
    v->status=p->committed?MEETING_SERVICE_COMMITTED:MEETING_SERVICE_ABORTED;
    return 0;
}

static int process(meeting_service_ctx *c,const meeting_service_request *r,meeting_service_result *v)
{
    service_pointer p;
    meeting_service_request prep;
    const meeting_service_attempt *a=&r->attempt;
    if(!a->sequence || zero(r->session,16) || r->op<1 || r->op>MEETING_SERVICE_CANCEL ||
       r->payload_size>MEETING_SERVICE_PAYLOAD_MAX || (r->payload_size && !r->payload) ||
       (r->payload_size!=0)!=(r->op==MEETING_SERVICE_AUTHORIZE && a->action!=MEETING_SERVICE_CLEAR))
        return MEETING_SERVICE_INVALID;
    if(active(c,&p,NULL,NULL) || !identity(&p,a) || c->guard(c->user,r)) return MEETING_SERVICE_UNCERTAIN;
    if(p.migrated && (!c->registered || !c->registered(c,a->installation_id,a->management_generation)))
        return MEETING_SERVICE_UNCERTAIN;
    if(a->action==MEETING_SERVICE_CLEAR){
        uint8_t hash[32];
        if(c->digest(c->user,(const uint8_t *)"clear",5,hash) || memcmp(hash,a->target,32))
            return MEETING_SERVICE_INVALID;
    }
    describe(&p,v);
    int pr=service_read_prep(c,&prep);
    if(pr<0) return MEETING_SERVICE_UNCERTAIN;
    bool cleaned=!pr && service_same(&prep.attempt,&p.last);
    if(cleaned){
        if(cleanup(c,&p,true)) return MEETING_SERVICE_UNCERTAIN;
        pr=1;
    }
    if(service_same(&p.last,a)){
        if(!pr || spare(c,&p,false) || (!cleaned && cleanup(c,&p,false))) return MEETING_SERVICE_UNCERTAIN;
        if(r->op==MEETING_SERVICE_ACK){
            if(!p.acked){
                p.acked=true;
                if(service_write_pointer(c,&p)) return MEETING_SERVICE_UNCERTAIN;
            }
            v->status=MEETING_SERVICE_ACKED;
            v->committed=p.committed;
            return 0;
        }
        if(r->op!=MEETING_SERVICE_QUERY && r->op!=MEETING_SERVICE_RECONCILE) return MEETING_SERVICE_INVALID;
        return terminal(v,&p);
    }
    if(!next(&p,a)) return MEETING_SERVICE_INVALID;
    if(pr){
        if(spare(c,&p,false)) return MEETING_SERVICE_UNCERTAIN;
        if(r->op==MEETING_SERVICE_QUERY){v->status=MEETING_SERVICE_UNKNOWN;return 0;}
        if(r->op!=MEETING_SERVICE_PREPARE && !(r->op==MEETING_SERVICE_RECONCILE && r->never_authorized))
            return MEETING_SERVICE_UNCERTAIN;
        if(p.migrated && p.generation==2 && p.committed &&
           (!c->retire_legacy || c->retire_legacy(c->user,p.last.baseline)))
            return MEETING_SERVICE_UNCERTAIN;
        if(spare(c,&p,true)) return MEETING_SERVICE_UNCERTAIN;
        if(r->op==MEETING_SERVICE_RECONCILE){
            if(!room(c,CLOSE_COST)) return MEETING_SERVICE_FULL;
            if(close_attempt(c,&p,a,false,p.floor,false)) return MEETING_SERVICE_UNCERTAIN;
            return terminal(v,&p);
        }
        /* PREPARE contains only the payload digest. Reserve the journal and
         * a durable abort + ACK now, then size the slot from AUTHORIZE. */
        if(!room(c,PREP_COST+CLOSE_COST+6))
            return MEETING_SERVICE_FULL;
        prep=*r;
        if(c->random(c->user,prep.challenge) || zero(prep.challenge,16) ||
           service_write_prep(c,&prep)) return MEETING_SERVICE_UNCERTAIN;
        memcpy(c->live_challenge,prep.challenge,16);
        c->started_ms=c->now_ms(c->user);
        return pending(v,&prep);
    }
    if(!service_same(a,&prep.attempt) || r->op==MEETING_SERVICE_ACK) return MEETING_SERVICE_INVALID;
    if(r->op==MEETING_SERVICE_QUERY){
        if(service_check_slot(c,p.slot^1,p.generation+1,a->id,a->target,
                              a->action==MEETING_SERVICE_CLEAR,NULL,NULL)<0) return MEETING_SERVICE_UNCERTAIN;
        v->status=MEETING_SERVICE_PENDING;
        return 0;
    }
    if(r->op==MEETING_SERVICE_PREPARE || r->op==MEETING_SERVICE_AUTHORIZE){
        if(r->utc!=prep.utc || memcmp(r->permit,prep.permit,16) || memcmp(r->session,prep.session,16))
            return MEETING_SERVICE_INVALID;
    }
    if(r->op!=MEETING_SERVICE_CANCEL && fresh(c,&prep,r)){
        if(r->op!=MEETING_SERVICE_AUTHORIZE) return pending(v,&prep);
        if(memcmp(prep.challenge,r->challenge,16)) return MEETING_SERVICE_INVALID;
        unsigned slot=p.slot^1;
        bool empty=a->action==MEETING_SERVICE_CLEAR;
        uint8_t hash[32];
        if(c->digest(c->user,empty?(const uint8_t *)"clear":r->payload,empty?5:r->payload_size,hash) ||
           memcmp(hash,a->target,32)) return MEETING_SERVICE_INVALID;
        if(!absent(c,SERVICE_SLOT0+slot)) return MEETING_SERVICE_UNCERTAIN;
        if(!room(c,CLOSE_COST+(r->payload_size+95)/32+6)){
            if(!room(c,CLOSE_COST)) return MEETING_SERVICE_FULL;
            if(close_attempt(c,&p,a,false,p.floor,true)) return MEETING_SERVICE_UNCERTAIN;
            return terminal(v,&p);
        }
        memset(c->live_challenge,0,16);
        if(service_stage(c,slot,r)) return MEETING_SERVICE_UNCERTAIN;
        uint64_t floor=p.floor;
        int rejected=c->validate(c->user,r,&floor);
        service_pointer current;
        meeting_service_request check;
        if(service_read_prep(c,&check) || !service_same(a,&check.attempt) ||
           memcmp(check.session,r->session,16) || memcmp(check.challenge,r->challenge,16) ||
           memcmp(check.permit,r->permit,16) || check.utc!=r->utc ||
           active(c,&current,NULL,NULL) || !next(&current,a) || current.slot!=p.slot ||
           current.floor!=p.floor || service_check_slot(c,slot,p.generation+1,a->id,a->target,empty,NULL,NULL) ||
           c->guard(c->user,r)) return MEETING_SERVICE_UNCERTAIN;
        if(!rejected && floor && floor>=p.floor && c->now_ms(c->user)-c->started_ms<TIMEOUT_MS){
            if(close_attempt(c,&p,a,true,floor,true)) return MEETING_SERVICE_UNCERTAIN;
            return terminal(v,&p);
        }
    }
    if(close_attempt(c,&p,a,false,p.floor,true)) return MEETING_SERVICE_UNCERTAIN;
    return terminal(v,&p);
}
int meeting_service_step(meeting_service_ctx *c,const meeting_service_request *r,meeting_service_result *v)
{
    if(!v || !r) return MEETING_SERVICE_INVALID;
    *v=(meeting_service_result){.attempt=r->attempt,.status=MEETING_SERVICE_MAINTENANCE};
    if(!enter(c)) return MEETING_SERVICE_INVALID;
    int rc=process(c,r,v);
    c->unlock(c->user);
    return rc;
}
int meeting_service_recover(meeting_service_ctx *c)
{
    if(!enter(c)) return MEETING_SERVICE_INVALID;
    memset(c->live_challenge,0,16);
    service_pointer p;
    meeting_service_request prep;
    int rc=MEETING_SERVICE_UNCERTAIN;
    if(active(c,&p,NULL,NULL)) goto done;
    int pr=service_read_prep(c,&prep);
    if(pr<0) goto done;
    if(!pr && !service_same(&p.last,&prep.attempt)){
        prep.op=MEETING_SERVICE_CANCEL;
        if(!next(&p,&prep.attempt) || c->guard(c->user,&prep)) goto done;
        rc=close_attempt(c,&p,&prep.attempt,false,p.floor,true);
    }else if(!cleanup(c,&p,!pr) && !spare(c,&p,false)) rc=0;
done:
    c->unlock(c->user);
    return rc;
}

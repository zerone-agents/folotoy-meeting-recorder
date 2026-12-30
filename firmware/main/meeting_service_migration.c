#include "meeting_service_migration.h"
#include "meeting_service_slots.h"
#include "meeting_service_budget.h"
#include "meeting_agent_mgmt.h"
#include <string.h>

enum { RECORD_SIZE=292, MIGRATION_COST=42 };
typedef meeting_migration_proof proof;
typedef meeting_service_ctx context;

static bool nonzero(const uint8_t *b,size_t n)
{
    while(n--) if(*b++) return true;
    return false;
}
static void put(uint8_t *p,uint64_t v,unsigned n)
{
    while(n--){*p++=(uint8_t)v;v>>=8;}
}
static uint64_t get(const uint8_t *p,unsigned n)
{
    uint64_t v=0;
    while(n) v=(v<<8)|p[--n];
    return v;
}
static bool enter(context *c)
{
    return c && c->migration && c->migration->source && c->migration->usb &&
           c->migration->auth && c->read && c->write && c->available && c->digest &&
           c->random && c->legacy && c->lock && c->unlock && !c->lock(c->user);
}
static int leave(context *c,int rc)
{
    c->unlock(c->user);
    return rc?MEETING_SERVICE_UNCERTAIN:MEETING_SERVICE_OK;
}
static bool absent(context *c,unsigned k)
{
    uint8_t b;
    size_t n=1;
    return c->read(c->storage,k,&b,&n)==1;
}
static bool room(context *c)
{
    return !meeting_service_budget_check(c->available(c->storage),MIGRATION_COST,c->reserve_entries);
}

static int save(context *c,const proof *p)
{
    const meeting_migration_source *s=&p->source;
    uint8_t b[RECORD_SIZE]={'M','S','M','1',s->version,p->stage,p->rotation,p->rotation_stage};
    memcpy(b+8,p->installation,16);
    memcpy(b+24,p->migration,16);
    memcpy(b+40,s->management_id,16);
    put(b+56,s->floor,8);
    memcpy(b+64,s->digest,32);
    memcpy(b+96,s->hardware,32);
    memcpy(b+128,s->credential,32);
    memcpy(b+160,s->anchor,32);
    memcpy(b+192,s->pending,32);
    put(b+224,p->generation,4);
    put(b+228,p->original_generation,4);
    memcpy(b+232,p->operation,16);
    memcpy(b+248,p->fingerprint,32);
    put(b+280,p->rotation_floor,8);
    put(b+288,service_record_crc(b,288),4);
    c->write(c->storage,SERVICE_MIGRATION,b,sizeof(b));
    uint8_t actual[RECORD_SIZE];
    size_t n=sizeof(actual);
    return c->read(c->storage,SERVICE_MIGRATION,actual,&n) || n!=sizeof(b) || memcmp(actual,b,n);
}
static int load(const context *c,proof *p)
{
    uint8_t b[RECORD_SIZE];
    size_t n=sizeof(b);
    if(c->read(c->storage,SERVICE_MIGRATION,b,&n) || n!=sizeof(b) || memcmp(b,"MSM1",4) ||
       get(b+288,4)!=service_record_crc(b,288) || b[5]<1 || b[5]>MEETING_MIGRATION_REGISTERED ||
       b[6]>MEETING_ROTATION_ACKED) return -1;
    *p=(proof){.stage=b[5],.rotation=b[6],.rotation_stage=b[7],
        .generation=get(b+224,4),.original_generation=get(b+228,4),.rotation_floor=get(b+280,8)};
    meeting_migration_source *s=&p->source;
    s->version=b[4];
    memcpy(p->installation,b+8,16);
    memcpy(p->migration,b+24,16);
    memcpy(s->management_id,b+40,16);
    s->floor=get(b+56,8);
    memcpy(s->digest,b+64,32);
    memcpy(s->hardware,b+96,32);
    memcpy(s->credential,b+128,32);
    memcpy(s->anchor,b+160,32);
    memcpy(s->pending,b+192,32);
    memcpy(p->operation,b+232,16);
    memcpy(p->fingerprint,b+248,32);
    return 0;
}
static bool valid_source(const meeting_migration_source *s)
{
    return (s->version==1 || s->version==2) && s->floor && nonzero(s->management_id,16) &&
           nonzero(s->digest,32) && nonzero(s->hardware,32) && nonzero(s->credential,32) &&
           nonzero(s->anchor,32) && nonzero(s->pending,32);
}
static bool same_source(const meeting_migration_source *a,const meeting_migration_source *b)
{
    return a->version==b->version && !memcmp(a->management_id,b->management_id,16) &&
        !memcmp(a->digest,b->digest,32) && !memcmp(a->hardware,b->hardware,32) &&
        !memcmp(a->credential,b->credential,32) && !memcmp(a->anchor,b->anchor,32) &&
        !memcmp(a->pending,b->pending,32);
}
static bool same(const proof *a,const proof *b)
{
    return same_source(&a->source,&b->source) && !memcmp(a->installation,b->installation,16) &&
           !memcmp(a->migration,b->migration,16) && a->original_generation==b->original_generation;
}
static int identity(const context *c,const proof *p,uint32_t *generation,uint8_t hash[32])
{
    meeting_mgmt_record key;
    int rc=-1;
    if(meeting_mgmt_load(&c->migration->management,&key)==MEETING_MGMT_OK &&
       key.state==MEETING_MGMT_ACTIVE && !memcmp(key.device_id,p->source.management_id,16) &&
       key.generation<=UINT32_MAX && !c->digest(c->user,key.secret,32,hash)){
        *generation=key.generation;
        rc=0;
    }
    meeting_mgmt_clear(&key);
    return rc;
}
static bool registered(const void *ctx,const uint8_t installation[16],uint32_t generation)
{
    const context *c=ctx;
    proof p;
    uint32_t current;
    uint8_t hash[32];
    return c->migration && !load(c,&p) && p.stage==MEETING_MIGRATION_REGISTERED &&
        p.generation==generation && !memcmp(p.installation,installation,16) &&
        !identity(c,&p,&current,hash) && current==generation &&
        (p.rotation==MEETING_ROTATION_NONE ||
         (p.rotation==MEETING_ROTATION_ACKED && !memcmp(p.fingerprint,hash,32)));
}
void meeting_migration_bind(context *c,const meeting_migration_io *io)
{
    c->migration=io;
    c->registered=registered;
}

int meeting_migration_begin(context *c,proof *out)
{
    if(!out || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p={.stage=MEETING_MIGRATION_INTENT};
    uint8_t hash[32];
    for(unsigned k=0;k<=SERVICE_MIGRATION;k++) if(!absent(c,k)) return leave(c,-1);
    if(!room(c) || c->migration->source(c->user,&p.source) || !valid_source(&p.source) ||
       c->legacy(c->user,p.source.digest) || identity(c,&p,&p.generation,hash) ||
       c->random(c->user,p.installation) || c->random(c->user,p.migration) ||
       !nonzero(p.installation,16) || !nonzero(p.migration,16) ||
       !memcmp(p.installation,p.migration,16)) return leave(c,-1);
    p.original_generation=p.generation;
    if(save(c,&p)) return leave(c,-1);
    *out=p;
    return leave(c,0);
}

/* Never create an absent pointer except under the original import intent.
 * A rotation in progress may leave the pointer one generation ahead of the
 * journal. Only an exact credential readback authorizes that transition. */
static int resume(context *c,proof *p)
{
    uint8_t hash[32];
    uint32_t current;
    service_pointer active;
    if(identity(c,p,&current,hash)) return -1;
    bool rotating=p->rotation==MEETING_ROTATION_INTENT;
    if(rotating){
        if(current!=p->generation+1 || memcmp(hash,p->fingerprint,32)) return -1;
    }else if(current!=p->generation || (p->rotation && memcmp(hash,p->fingerprint,32))) return -1;
    int rc=service_read_pointer(c,&active);
    if(rc<0 || (!rc && (!active.migrated || memcmp(active.last.installation_id,p->installation,16) ||
                       memcmp(active.last.management_id,p->source.management_id,16) ||
                       (active.last.management_generation!=current &&
                        (!rotating || active.last.management_generation!=p->generation))))) return -1;
    if(!rc && (active.last.sequence ||
       (p->stage==MEETING_MIGRATION_REGISTERED && !rotating && !absent(c,SERVICE_PREP)))){
        return p->stage==MEETING_MIGRATION_REGISTERED && !rotating?0:-1;
    }
    meeting_migration_source source;
    if(c->migration->source(c->user,&source) || !same_source(&source,&p->source) ||
       source.floor<p->source.floor || c->legacy(c->user,source.digest) ||
       !absent(c,SERVICE_PREP) || !absent(c,SERVICE_SLOT0) || !absent(c,SERVICE_SLOT1)) return -1;
    if(rc==1){
        if(p->stage!=MEETING_MIGRATION_INTENT) return -1;
        active=(service_pointer){.migrated=true,.acked=true,.generation=1,.state=SERVICE_LEGACY};
        memcpy(active.last.installation_id,p->installation,16);
        memcpy(active.last.management_id,source.management_id,16);
        memcpy(active.digest,source.digest,32);
    }
    if(active.state!=SERVICE_LEGACY || active.generation!=1 || memcmp(active.digest,source.digest,32) ||
       source.floor<active.floor) return -1;
    if(active.last.management_generation!=current || active.floor!=source.floor){
        active.last.management_generation=current;
        active.floor=source.floor;
        if(service_write_pointer(c,&active)) return -1;
    }
    if(!rotating && p->stage!=MEETING_MIGRATION_INTENT && p->source.floor==source.floor) return 0;
    p->source.floor=source.floor;
    if(p->stage==MEETING_MIGRATION_INTENT) p->stage=MEETING_MIGRATION_PENDING;
    if(rotating){
        p->generation=current;
        p->rotation=MEETING_ROTATION_RECEIPT;
    }
    return save(c,p);
}
int meeting_migration_recover(context *c)
{
    if(!enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    return leave(c,load(c,&p) || resume(c,&p));
}
static int authenticate(context *c,proof *p,const uint8_t *nonce)
{
    return !nonce || !nonzero(nonce,16) || load(c,p) || resume(c,p) ||
           c->migration->auth(c->user,p->generation,nonce);
}
int meeting_migration_query(context *c,const uint8_t nonce[16],proof *out)
{
    if(!out || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    int rc=authenticate(c,&p,nonce);
    if(!rc) *out=p;
    return leave(c,rc);
}
int meeting_migration_confirm(context *c,const uint8_t nonce[16],const proof *pending)
{
    if(!pending || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    if(authenticate(c,&p,nonce) || !same(&p,pending) || p.generation!=pending->generation ||
       pending->stage!=MEETING_MIGRATION_PENDING || pending->source.floor>p.source.floor ||
       p.rotation==MEETING_ROTATION_RECEIPT) return leave(c,-1);
    if(p.stage==MEETING_MIGRATION_REGISTERED) return leave(c,0);
    p.stage=MEETING_MIGRATION_REGISTERED;
    return leave(c,save(c,&p));
}

static int fingerprint(context *c,const char *text,uint8_t out[32])
{
    static const char digits[]="0123456789abcdef";
    uint8_t secret[32]={0};
    int rc=-1;
    if(!text || strlen(text)!=64) return -1;
    for(unsigned i=0;i<64;i++){
        const char *d=strchr(digits,text[i]);
        if(!d) goto done;
        secret[i/2]=(uint8_t)((secret[i/2]<<4)|(d-digits));
    }
    if(nonzero(secret,32)) rc=c->digest(c->user,secret,32,out);
done:
    for(unsigned i=0;i<32;i++) ((volatile uint8_t *)secret)[i]=0;
    return rc;
}
int meeting_migration_rotate(context *c,const proof *expected,const uint8_t operation[16],
    const char *secret,bool ledger_present,proof *receipt)
{
    if(!expected || !operation || !nonzero(operation,16) || !receipt || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    uint32_t current;
    uint8_t hash[32],target[32];
    service_pointer active;
    if(c->migration->usb(c->user) || load(c,&p) || !same(&p,expected) ||
       (p.stage==MEETING_MIGRATION_REGISTERED && !ledger_present) ||
       fingerprint(c,secret,target) || identity(c,&p,&current,hash) ||
       expected->generation==UINT32_MAX || !absent(c,SERVICE_PREP)) return leave(c,-1);
    int rc=service_read_pointer(c,&active);
    if(rc<0 || (!rc && (active.last.sequence || !active.migrated || active.state!=SERVICE_LEGACY ||
        active.generation!=1 || memcmp(active.digest,p.source.digest,32) ||
        memcmp(active.last.management_id,p.source.management_id,16) ||
        (active.last.management_generation!=p.generation && active.last.management_generation!=current) ||
        memcmp(active.last.installation_id,p.installation,16))) ||
        (rc==1 && p.stage!=MEETING_MIGRATION_INTENT)) return leave(c,-1);
    meeting_migration_source source;
    if(c->migration->source(c->user,&source) || !same_source(&source,&p.source) ||
       source.floor<p.source.floor || (!rc && source.floor<active.floor) ||
       c->legacy(c->user,source.digest) || !absent(c,SERVICE_SLOT0) || !absent(c,SERVICE_SLOT1))
        return leave(c,-1);
    if(!memcmp(operation,p.operation,16)){
        if(memcmp(target,p.fingerprint,32) || expected->stage!=p.rotation_stage ||
           expected->source.floor!=p.rotation_floor ||
           expected->generation+(p.rotation!=MEETING_ROTATION_INTENT)!=p.generation) return leave(c,-1);
    }else{
        if((p.rotation!=MEETING_ROTATION_NONE && p.rotation!=MEETING_ROTATION_ACKED) ||
           p.stage!=expected->stage || p.generation!=expected->generation || current!=p.generation ||
           !memcmp(hash,target,32) || !room(c) ||
           expected->source.floor!=p.source.floor) return leave(c,-1);
        p.rotation=MEETING_ROTATION_INTENT;
        p.rotation_stage=p.stage;
        p.rotation_floor=p.source.floor;
        memcpy(p.operation,operation,16);
        memcpy(p.fingerprint,target,32);
        if(save(c,&p)) return leave(c,-1);
    }
    if(p.rotation==MEETING_ROTATION_INTENT && current==p.generation){
        /* An error may mean the write succeeded. Only resume's fresh read
         * decides whether it is safe to publish the next generation. */
        meeting_agent_mgmt_maintain(&c->migration->management,p.source.management_id,
                                    secret,p.generation,false,true);
    }
    if(resume(c,&p)) return leave(c,-1);
    *receipt=p;
    return leave(c,0);
}
int meeting_migration_ack(context *c,const uint8_t nonce[16],const uint8_t operation[16],uint32_t generation)
{
    if(!operation || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    if(authenticate(c,&p,nonce) || p.generation!=generation || memcmp(operation,p.operation,16) ||
       p.rotation<MEETING_ROTATION_RECEIPT) return leave(c,-1);
    if(p.rotation==MEETING_ROTATION_ACKED) return leave(c,0);
    p.rotation=MEETING_ROTATION_ACKED;
    return leave(c,save(c,&p));
}

int meeting_migration_usb_snapshot(context *c,proof *out)
{
    if(!out || !enter(c)) return MEETING_SERVICE_INVALID;
    proof p;
    meeting_migration_source source;
    if(c->migration->usb(c->user) || load(c,&p) || c->migration->source(c->user,&source) ||
       !same_source(&p.source,&source) || source.floor<p.source.floor) return leave(c,-1);
    *out=p;
    return leave(c,0);
}

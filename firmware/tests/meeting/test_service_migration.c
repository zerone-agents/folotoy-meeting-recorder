#include "meeting_service_migration.h"
#include "meeting_service_slots.h"
#include <assert.h>
#include <string.h>

static struct {
    uint8_t blobs[6][5144];
    size_t sizes[6];
    unsigned writes, fail, nonce, locked, generation, floor;
    bool after;
} f;
static meeting_service_ctx ctx;
static int read_blob(void *u,unsigned key,uint8_t *b,size_t *size)
{
    (void)u;
    assert(f.locked && key<6);
    if(!f.sizes[key]) return 1;
    if(f.sizes[key]>*size) return -1;
    *size=f.sizes[key];
    memcpy(b,f.blobs[key],*size);
    return 0;
}
static int write_blob(void *u,unsigned key,const uint8_t *b,size_t size)
{
    (void)u;
    assert(f.locked && key<6 && size<=5144);
    bool fail=++f.writes==f.fail;
    if(fail && !f.after) return -1;
    if(size) memcpy(f.blobs[key],b,size);
    f.sizes[key]=size;
    return fail?-1:0;
}
static int load(void *u,uint8_t *b)
{
    size_t n=64;
    return read_blob(u,5,b,&n);
}
static bool save(void *u,const uint8_t *b){return !write_blob(u,5,b,64);}
static int lock(void *u){(void)u;assert(!f.locked++);return 0;}
static void unlock(void *u){(void)u;assert(!--f.locked);}
static int random_id(void *u,uint8_t *id){(void)u;memset(id,++f.nonce,16);return 0;}
static int hash(void *u,const uint8_t *b,size_t n,uint8_t *out)
{(void)u;assert(n);memset(out,*b,32);return 0;}
static size_t available(void *u){(void)u;return 500;}
static int legacy(void *u,const uint8_t *b){(void)u;return *b!=1;}
static int source(void *u,meeting_migration_source *s)
{
    (void)u;
    *s=(meeting_migration_source){.version=1,.digest={1},.hardware={2},.credential={3},
        .anchor={4},.pending={5},.floor=f.floor,.management_id={7}};
    return 0;
}
static int usb(void *u){(void)u;return 0;}
static int auth(void *u,uint32_t generation,const uint8_t *nonce)
{(void)u;return generation!=f.generation || !nonce[0];}
static int guard(void *u,const meeting_service_request *r){(void)u;(void)r;return 0;}
static int finish(void *u,const meeting_service_attempt *a,bool committed,uint64_t t)
{(void)u;(void)a;(void)committed;(void)t;return 0;}
static int validate(void *u,const meeting_service_request *r,uint64_t *t)
{(void)u;(void)r;*t=12;return 0;}
static uint64_t now(void *u){(void)u;return 1;}
static meeting_migration_io io={.management={.read=load,.write_sync=save},.source=source,.usb=usb,.auth=auth};
static void setup(void)
{
    memset(&f,0,sizeof(f));
    f.generation=1;
    f.floor=10;
    meeting_mgmt_record key={.generation=1,.state=MEETING_MGMT_ACTIVE,.secret={1},.device_id={7}};
    assert(meeting_mgmt_encode(&key,f.blobs[5]));
    f.sizes[5]=64;
    ctx=(meeting_service_ctx){.lock=lock,.unlock=unlock,.random=random_id,.read=read_blob,
        .write=write_blob,.digest=hash,.legacy=legacy,.available=available,.guard=guard,
        .finish=finish,.validate=validate,.now_ms=now};
    meeting_migration_bind(&ctx,&io);
}
static const uint8_t nonce[16]={8};
static void test_rotate_pending(int stage,int fault,bool after)
{
    setup();
    meeting_migration_proof old,proof;
    assert(!meeting_migration_begin(&ctx,&old));
    if(stage){
        assert(!meeting_migration_recover(&ctx));
        assert(!meeting_migration_query(&ctx,nonce,&old));
    }
    if(stage==3){
        assert(!meeting_migration_confirm(&ctx,nonce,&old));
        assert(!meeting_migration_query(&ctx,nonce,&old));
    }
    uint8_t operation[16]={9};
    char secret[65];
    memset(secret,'2',64);
    secret[64]=0;
    f.fail=f.writes+fault;
    f.after=after;
    int rc=meeting_migration_rotate(&ctx,&old,operation,secret,stage>=2,&proof);
    if(rc){
        if(fault!=1) meeting_migration_recover(&ctx);
        assert(!meeting_migration_rotate(&ctx,&old,operation,secret,stage>=2,&proof));
    }
    assert(proof.generation==2 && proof.source.floor==10);
    assert(!memcmp(proof.installation,old.installation,16) && !memcmp(proof.migration,old.migration,16));
    assert(meeting_migration_confirm(&ctx,nonce,&old));
    assert(meeting_migration_ack(&ctx,nonce,operation,1));
    f.generation=2;
    if(meeting_migration_ack(&ctx,nonce,operation,2)) assert(!meeting_migration_ack(&ctx,nonce,operation,2));
    assert(!meeting_migration_ack(&ctx,nonce,operation,2));
    f.floor=11;
    assert(!meeting_migration_recover(&ctx));
    assert(!meeting_migration_query(&ctx,nonce,&proof));
    assert(proof.source.floor==11 && proof.generation==2);
    if(stage==3) assert(proof.stage==MEETING_MIGRATION_REGISTERED);
    else assert(!meeting_migration_confirm(&ctx,nonce,&proof));
    meeting_service_request r={.op=1,.session={1},.attempt={.generation=1,.sequence=1,
        .management_generation=2,.management_id={7},.id={6},.issuance_id={3},.action=3,.baseline={1}}};
    memcpy(r.attempt.installation_id,proof.installation,16);
    memset(r.attempt.target,9,32);
    meeting_service_result result;
    assert(!meeting_service_step(&ctx,&r,&result) && result.status==17);
    memcpy(r.challenge,result.challenge,16);
    r.op=2;
    r.payload=operation;
    r.payload_size=16;
    assert(!meeting_service_step(&ctx,&r,&result) && result.status==19 && result.generation==2);
}
static void test_missing_ledger(void)
{
    setup();
    meeting_migration_proof proof;
    assert(!meeting_migration_begin(&ctx,&proof));
    assert(!meeting_migration_recover(&ctx));
    assert(!meeting_migration_query(&ctx,nonce,&proof));
    assert(!meeting_migration_confirm(&ctx,nonce,&proof));
    assert(meeting_migration_begin(&ctx,&proof));
    assert(meeting_migration_rotate(&ctx,&proof,nonce,"",false,&proof));
    f.floor=9;
    assert(meeting_migration_recover(&ctx));
    f.sizes[4]=0;
    assert(meeting_migration_begin(&ctx,&proof));
}
int main(void)
{
    for(int stage=0;stage<4;stage++)
        for(int fault=1;fault<=5;fault++)
            for(int after=0;after<2;after++) test_rotate_pending(stage,fault,after);
    test_missing_ledger();
    return 0;
}

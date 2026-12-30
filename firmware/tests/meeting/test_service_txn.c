#include "meeting_service_slots.h"
#include <assert.h>
#include <string.h>

typedef struct {
    uint8_t data[4][5144];
    size_t len[4], free;
    int writes, fail, mode, locked, finish, reject;
    uint64_t now;
} fake;

static int read_blob(void *p,unsigned k,uint8_t *out,size_t *n)
{
    fake *f=p;
    assert(f->locked && k<4);
    if (!f->len[k]) return 1;
    if (*n<f->len[k]) return -1;
    *n=f->len[k];
    memcpy(out,f->data[k],*n);
    return 0;
}
static int write_blob(void *p,unsigned k,const uint8_t *b,size_t n)
{
    fake *f=p;
    assert(f->locked && k<4 && n<=5144);
    bool hit=++f->writes==f->fail;
    if (hit && f->mode==1) return -1;
    if (n) memcpy(f->data[k],b,n);
    f->len[k]=n;
    if (hit && f->mode==3 && n) f->data[k][0]^=1;
    return hit?-1:0;
}
static size_t available(void *p){return ((fake *)p)->free;}
static int lock(void *p){assert(!((fake *)p)->locked++);return 0;}
static void unlock(void *p){assert(--((fake *)p)->locked==0);}
static int guard(void *p,const meeting_service_request *r){(void)r;assert(((fake *)p)->locked);return 0;}
static int validate(void *p,const meeting_service_request *r,uint64_t *floor)
{(void)r;*floor=10;return ((fake *)p)->reject;}
static int finish(void *p,const meeting_service_attempt *a,bool committed,uint64_t floor)
{(void)a;(void)floor;((fake *)p)->finish=committed?19:20;return 0;}
static int random_bytes(void *p,uint8_t b[16]){(void)p;memset(b,7,16);return 0;}
static uint64_t now(void *p){return ((fake *)p)->now;}
static int digest(void *p,const uint8_t *b,size_t n,uint8_t out[32])
{(void)p;assert(n);memset(out,b[0],32);return 0;}
static int legacy(void *p,const uint8_t *b){(void)p;return b[0]!=9;}
static int retire(void *p,unsigned slot,uint64_t generation)
{(void)p;(void)slot;(void)generation;return 0;}
static meeting_service_ctx ctx;
static fake store;
static meeting_service_request req;
static meeting_service_result res;
static void setup(bool migrated)
{
    store=(fake){.free=500};
    ctx=(meeting_service_ctx){.user=&store,.storage=&store,.read=read_blob,.write=write_blob,
        .available=available,.lock=lock,.unlock=unlock,.guard=guard,.validate=validate,.finish=finish,
        .random=random_bytes,.now_ms=now,.digest=digest,.legacy=legacy,.retire=retire};
    req=(meeting_service_request){.session={4},.attempt={.sequence=1,.management_generation=1,
        .installation_id={1},.management_id={2},.id={3},.issuance_id={5},.action=migrated?3:1,
        .generation=migrated,.baseline={migrated?9:0}}};
    memset(req.attempt.target,8,32);
    assert(!meeting_service_initialize(&ctx,req.attempt.installation_id,req.attempt.management_id,
        1,migrated?req.attempt.baseline:NULL,migrated?10:0));
}
static int step(int op)
{
    static const uint8_t data[]={8};
    req.op=op;
    req.payload_size=(op==2 && req.attempt.action!=4);
    req.payload=req.payload_size?data:NULL;
    meeting_service_step(&ctx,&req,&res);
    return res.status;
}
static void execute(void)
{
    assert(step(1)==17);
    memcpy(req.challenge,res.challenge,16);
    assert(step(2)==19);
    assert(step(5)==24 && step(5)==24);
}
static void clear_action(void)
{
    req.attempt.action=4;
    memset(req.attempt.issuance_id,0,16);
    memset(req.attempt.target,'c',32);
}
static void test_unreceived(void)
{
    for(int action=1;action<=4;action++){
        setup(action!=1);
        if(action==2 || action==4) clear_action();
        if(action==2){
            execute();
            req.attempt.sequence++;
            req.attempt.generation++;
            req.attempt.id[0]++;
            req.attempt.issuance_id[0]=5;
            memcpy(req.attempt.baseline,req.attempt.target,32);
            memset(req.attempt.target,8,32);
            req.attempt.action=2;
        }
        assert(step(3)==22);
        req.never_authorized=true;
        assert(step(4)==20 && res.closed==req.attempt.sequence);
        assert(step(1)!=17 && step(2)!=19);
        assert(step(5)==24 && step(3)==20);
        assert(!meeting_service_recover(&ctx));
        assert(step(3)==20);
    }
}
static void test_uncertain(void)
{
    setup(false);
    assert(step(4)==23);
    assert(step(3)==22);
    store.free=5;
    assert(step(1)==23);
    store.free=500;
    assert(step(1)==17);
    assert(step(2)==23);
    req.session[0]++;
    assert(step(4)==20);
    assert(step(5)==24);
    req.attempt.sequence++;
    req.attempt.id[0]++;
    assert(step(1)==17);
    memcpy(req.challenge,res.challenge,16);
    store.now=60001;
    assert(step(2)==20);
    assert(step(3)==20);
}
static void test_faults(void)
{
    for(int mode=1;mode<=3;mode++)for(int i=2;i<=6;i++){
        setup(false);
        store.fail=i;
        store.mode=mode;
        if(step(1)==17){
            memcpy(req.challenge,res.challenge,16);
            if(step(2)==19) step(5);
        }
        int terminal=store.finish;
        int rc=meeting_service_recover(&ctx);
        int status=step(3);
        if(rc){assert(status==23 && mode==3);continue;}
        if(status==22){assert(i==2 && mode==1);continue;}
        assert(status==19 || status==20);
        assert(!terminal || terminal==status);
        assert(step(4)==status && step(5)==24);
        assert(!meeting_service_recover(&ctx) && step(3)==status);
    }
}
static void test_wire(void)
{
    uint8_t data[213]={'M','S','C','1',2,1,1,0,[8]=1,[24]=2,[40]=1,[44]=1,[92]=8,
        [124]=5,[140]=4,[156]=7,[172]=3,[188]=9,[196]=2,[212]=8};
    assert(!meeting_service_decode(data,sizeof(data),&req));
    assert(req.attempt.sequence==1 && req.utc==9 && req.payload_size==1 && req.payload[0]==8);
    uint8_t out[109];
    res=(meeting_service_result){.status=19,.generation=1,.floor=10};
    assert(!meeting_service_encode(&req,&res,out));
    assert(!memcmp(out,"MSR1",4) && out[4]==19 && out[5]==2 && out[21]==4 && out[53]==1 && out[61]==1 && out[101]==10);
    data[7]=1;
    assert(meeting_service_decode(data,sizeof(data),&req));
    assert(meeting_service_decode(data,211,&req));
}
static void advance(int action)
{
    req.attempt.action=action;
    req.attempt.sequence=res.closed+1;
    req.attempt.generation=res.generation;
    req.attempt.id[0]++;
    req.attempt.issuance_id[0]=5;
    memcpy(req.attempt.baseline,res.digest,32);
    if(action==4) clear_action();
    else memset(req.attempt.target,8,32);
}
static void test_repeated(void)
{
    setup(false);
    execute();
    uint8_t b[1];
    size_t n=sizeof(b);
    assert(!meeting_service_active(&ctx,b,&n,&res) && n==1 && b[0]==8 && res.generation==1);
    advance(3);
    execute();
    advance(4);
    ctx.retire=NULL;
    assert(step(1)==23);
    ctx.retire=retire;
    execute();
    assert(!meeting_service_recover(&ctx));
    assert(!meeting_service_active(&ctx,b,&n,&res) && !n && res.generation==3 && res.floor==10);
    advance(2);
    store.reject=1;
    assert(step(1)==17);
    memcpy(req.challenge,res.challenge,16);
    assert(step(2)==20 && res.generation==3 && res.floor==10);
    assert(step(5)==24);
    advance(2);
    store.reject=0;
    execute();
    assert(res.generation==4 && res.closed==5);
    store.data[2][60]^=1;
    assert(meeting_service_recover(&ctx) && step(3)==23);
}
static void test_pending(void)
{
    setup(false);
    assert(step(1)==17);
    req.attempt.target[0]++;
    assert(step(1)==23);
    req.attempt.target[0]--;
    assert(step(1)==17);
    memcpy(req.challenge,res.challenge,16);
    req.session[1]++;
    assert(step(2)==23);
    assert(!meeting_service_recover(&ctx) && step(3)==20);
    assert(step(5)==24);
    setup(true);
    store.len[2]=1;
    assert(step(3)==23);
}
static int retiring;
static bool registered_test(const void *c,const uint8_t id[16],uint32_t gen)
{return c==&ctx&&id[0]==1&&gen==1;}
static int retire_test(void *u,const uint8_t baseline[32])
{
    assert(u==&store&&baseline[0]==9&&store.locked);
    return ++retiring==1?-1:0;
}
static void test_migrated_retirement(void)
{
    setup(true);
    service_pointer p;
    assert(!lock(&store)&&!service_read_pointer(&ctx,&p));
    p.migrated=true;
    assert(!service_write_pointer(&ctx,&p));
    unlock(&store);
    ctx.registered=registered_test;
    ctx.retire_legacy=retire_test;
    execute();
    assert(!retiring);
    req.attempt.generation++;
    req.attempt.sequence++;
    req.attempt.id[0]++;
    memcpy(req.attempt.baseline,req.attempt.target,32);
    assert(step(3)==22&&!retiring);
    assert(step(1)==23&&retiring==1);
    assert(step(1)==17&&retiring==2);
}
int main(void)
{
    /* A small credential fits even when a maximum-size slot would not. */
    setup(true);
    store.free=100;
    execute();
    setup(true);
    store.free=100;
    assert(step(1)==17);
    memcpy(req.challenge,res.challenge,16);
    store.free=ctx.reserve_entries+24;
    assert(step(2)==20 && res.generation==1 && res.digest[0]==9);
    assert(step(3)==20 && step(5)==24);
    test_migrated_retirement();
    test_unreceived();
    test_uncertain();
    test_faults();
    test_wire();
    test_repeated();
    test_pending();
    setup(true);
    execute();
    return 0;
}

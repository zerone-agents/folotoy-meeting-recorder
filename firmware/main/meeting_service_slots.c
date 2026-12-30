#include "meeting_service_slots.h"
#include <stdlib.h>
#include <string.h>

enum { POINTER_SIZE=232, PREP_SIZE=216, SLOT_HEADER=64,
       SLOT_MAX=SLOT_HEADER+MEETING_SERVICE_PAYLOAD_MAX };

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
uint32_t service_record_crc(const uint8_t *p,size_t n)
{
    uint32_t c=~0u;
    while(n--){
        c^=*p++;
        for(unsigned i=0;i<8;i++) c=(c>>1)^(0xedb88320u&(0u-(c&1u)));
    }
    return ~c;
}
static void release(uint8_t *p,size_t n)
{
    volatile uint8_t *q=p;
    while(n--) *q++=0;
    free(p);
}

/* Canonical little-endian form, independent of alignment and ABI. */
static void pack(uint8_t *b,const meeting_service_attempt *a)
{
    memcpy(b,a->installation_id,16);
    memcpy(b+16,a->id,16);
    put(b+32,a->management_generation,4);
    put(b+36,a->sequence,8);
    put(b+44,a->generation,8);
    memcpy(b+52,a->baseline,32);
    memcpy(b+84,a->target,32);
    memcpy(b+116,a->issuance_id,16);
    memcpy(b+132,a->management_id,16);
    b[148]=a->action;
}
static void unpack(const uint8_t *b,meeting_service_attempt *a)
{
    memcpy(a->installation_id,b,16);
    memcpy(a->id,b+16,16);
    a->management_generation=get(b+32,4);
    a->sequence=get(b+36,8);
    a->generation=get(b+44,8);
    memcpy(a->baseline,b+52,32);
    memcpy(a->target,b+84,32);
    memcpy(a->issuance_id,b+116,16);
    memcpy(a->management_id,b+132,16);
    a->action=b[148];
}
bool service_same(const meeting_service_attempt *a,const meeting_service_attempt *b)
{
    uint8_t x[149],y[149];
    pack(x,a);
    pack(y,b);
    return !memcmp(x,y,sizeof(x));
}

int meeting_service_decode(const uint8_t *b,size_t n,meeting_service_request *r)
{
    if(!r || !b || n<MEETING_SERVICE_HEADER_SIZE || n>MEETING_SERVICE_HEADER_SIZE+MEETING_SERVICE_PAYLOAD_MAX ||
       memcmp(b,"MSC1",4) || !b[4] || b[4]>MEETING_SERVICE_ACK ||
       !b[5] || b[5]>MEETING_SERVICE_CLEAR || b[6]>1 || b[7]) return MEETING_SERVICE_INVALID;
    *r=(meeting_service_request){.op=b[4],.never_authorized=!b[6],.utc=get(b+188,8)};
    uint8_t a[149];
    memcpy(a,b+8,132);
    memcpy(a+132,b+196,16);
    a[148]=b[5];
    unpack(a,&r->attempt);
    memcpy(r->session,b+140,16);
    memcpy(r->challenge,b+156,16);
    memcpy(r->permit,b+172,16);
    r->payload_size=n-MEETING_SERVICE_HEADER_SIZE;
    if(r->payload_size) r->payload=b+MEETING_SERVICE_HEADER_SIZE;
    if((r->op==MEETING_SERVICE_AUTHORIZE && r->never_authorized) ||
       (r->op==MEETING_SERVICE_PREPARE && !r->never_authorized)) return MEETING_SERVICE_INVALID;
    if((r->op==MEETING_SERVICE_AUTHORIZE && r->attempt.action!=MEETING_SERVICE_CLEAR)
        !=(r->payload_size!=0)) return MEETING_SERVICE_INVALID;
    return 0;
}

int meeting_service_encode(const meeting_service_request *r,const meeting_service_result *v,
                           uint8_t b[MEETING_SERVICE_RESPONSE_SIZE])
{
    if(!r || !v || !b) return MEETING_SERVICE_INVALID;
    memcpy(b,"MSR1",4);
    b[4]=v->status;
    memcpy(b+5,r->attempt.id,16);
    memcpy(b+21,r->session,16);
    memcpy(b+37,v->challenge,16);
    put(b+53,r->attempt.sequence,8);
    put(b+61,v->generation,8);
    memcpy(b+69,v->digest,32);
    put(b+101,v->floor,8);
    return 0;
}

static int read_record(meeting_service_ctx *c,unsigned key,uint8_t *b,size_t n,const char *magic)
{
    size_t actual=n;
    int rc=c->read(c->storage,key,b,&actual);
    if(rc) return rc;
    return actual==n && !memcmp(b,magic,4) && get(b+n-4,4)==service_record_crc(b,n-4)?0:-1;
}

static int replace(meeting_service_ctx *c,unsigned key,uint8_t *b,size_t n)
{
    uint8_t check[POINTER_SIZE];
    size_t actual=sizeof(check);
    put(b+n-4,service_record_crc(b,n-4),4);
    c->write(c->storage,key,b,n);
    return !c->read(c->storage,key,check,&actual) && actual==n && !memcmp(check,b,n)?0:-1;
}

int service_erase(meeting_service_ctx *c,unsigned key)
{
    uint8_t b;
    size_t n=1;
    c->write(c->storage,key,NULL,0);
    return c->read(c->storage,key,&b,&n)==1?0:-1;
}

int service_read_pointer(meeting_service_ctx *c,service_pointer *p)
{
    uint8_t b[POINTER_SIZE];
    int rc=read_record(c,SERVICE_POINTER,b,sizeof(b),"MSP1");
    if(rc) return rc;
    if(b[4]>SERVICE_EMPTY || b[5]>1 || b[6]>1 || b[7]>1) return -1;
    p->state=b[4]; p->slot=b[5]; p->committed=b[6]; p->acked=b[7];
    p->generation=get(b+8,8);
    p->floor=get(b+16,8);
    memcpy(p->active_id,b+24,16);
    memcpy(p->digest,b+40,32);
    unpack(b+72,&p->last);
    if(b[221]>1) return -1;
    p->migrated=b[221];
    return 0;
}
int service_write_pointer(meeting_service_ctx *c,const service_pointer *p)
{
    uint8_t b[POINTER_SIZE]={'M','S','P','1',p->state,p->slot,p->committed,p->acked};
    put(b+8,p->generation,8);
    put(b+16,p->floor,8);
    memcpy(b+24,p->active_id,16);
    memcpy(b+40,p->digest,32);
    pack(b+72,&p->last);
    b[221]=p->migrated;
    return replace(c,SERVICE_POINTER,b,sizeof(b));
}

int service_read_prep(meeting_service_ctx *c,meeting_service_request *r)
{
    uint8_t b[PREP_SIZE];
    int rc=read_record(c,SERVICE_PREP,b,sizeof(b),"MST1");
    if(rc) return rc;
    *r=(meeting_service_request){.op=MEETING_SERVICE_PREPARE,.utc=get(b+204,8)};
    unpack(b+4,&r->attempt);
    memcpy(r->session,b+156,16);
    memcpy(r->challenge,b+172,16);
    memcpy(r->permit,b+188,16);
    return 0;
}
int service_write_prep(meeting_service_ctx *c,const meeting_service_request *r)
{
    uint8_t b[PREP_SIZE]={'M','S','T','1'};
    pack(b+4,&r->attempt);
    memcpy(b+156,r->session,16);
    memcpy(b+172,r->challenge,16);
    memcpy(b+188,r->permit,16);
    put(b+204,r->utc,8);
    return replace(c,SERVICE_PREP,b,sizeof(b));
}

/* CRC covers the slot's generation, attempt ID, digest and exact payload.
 * The digest is independently recomputed, including for a clear marker. */
int service_check_slot(meeting_service_ctx *c,unsigned slot,uint64_t gen,const uint8_t id[16],
                       const uint8_t digest[32],bool empty,uint8_t *out,size_t *size)
{
    uint8_t *b=malloc(SLOT_MAX),hash[32];
    if(!b) return -1;
    size_t n=SLOT_MAX;
    int rc=c->read(c->storage,SERVICE_SLOT0+slot,b,&n);
    if(!rc){
        rc=-1;
        if(n>=SLOT_HEADER && n<=SLOT_MAX && empty==(n==SLOT_HEADER) &&
           !memcmp(b,"MSS1",4) && get(b+4,8)==gen && (id==NULL || !memcmp(b+12,id,16)) &&
           !memcmp(b+28,digest,32) && get(b+n-4,4)==service_record_crc(b,n-4) &&
           !c->digest(c->user,empty?(const uint8_t *)"clear":b+60,empty?5:n-SLOT_HEADER,hash) &&
           !memcmp(hash,digest,32) && (!out || (size && *size>=n-SLOT_HEADER))){
            rc=0;
            if(out) memcpy(out,b+60,n-SLOT_HEADER);
            if(size) *size=n-SLOT_HEADER;
        }
    }
    release(b,SLOT_MAX);
    return rc;
}

int service_stage(meeting_service_ctx *c,unsigned slot,const meeting_service_request *r)
{
    const meeting_service_attempt *a=&r->attempt;
    size_t n=SLOT_HEADER+r->payload_size;
    uint8_t *b=malloc(n);
    if(!b) return -1;
    memcpy(b,"MSS1",4);
    put(b+4,a->generation+1,8);
    memcpy(b+12,a->id,16);
    memcpy(b+28,a->target,32);
    if(r->payload_size) memcpy(b+60,r->payload,r->payload_size);
    put(b+n-4,service_record_crc(b,n-4),4);
    c->write(c->storage,SERVICE_SLOT0+slot,b,n);
    release(b,n);
    return service_check_slot(c,slot,a->generation+1,a->id,a->target,a->action==MEETING_SERVICE_CLEAR,NULL,NULL);
}

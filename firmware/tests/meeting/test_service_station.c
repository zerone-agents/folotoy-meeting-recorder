#include "meeting_service_station.h"
#include "meeting_service_legacy.h"
#include "meeting_management_credential_nvs.h"
#include <assert.h>
#include <string.h>

static uint8_t stream[1400];
static size_t sent;
static unsigned confirmed,rotated;
static bool authorized=true;
static meeting_migration_proof p={
    .installation={1},.migration={2},.generation=1,.original_generation=1,.stage=2,
    .source={.management_id={3},.version=1,.floor=1800000000}
};
bool meeting_pairing_ble_session_valid(meeting_pairing_token t){return t.session==3 && t.generation==5;}
bool meeting_commission_allowed(void){return authorized;}
bool usb_serial_jtag_is_connected(void){return true;}
int usb_serial_jtag_write_bytes(const void *data,size_t n,unsigned timeout)
{
    (void)timeout;assert(sent+n<=sizeof(stream));
    memcpy(stream+sent,data,n);sent+=n;return (int)n;
}
int usb_serial_jtag_read_bytes(void *data,size_t n,unsigned timeout)
{
    (void)timeout;
    assert(n==129 && sent==643 && !memcmp(stream,"MUK1\n",5));
    uint8_t *b=data;
    memcpy(b,stream+5,16);
    memset(b+16,4,32);memset(b+48,2,16);b[64]=1;memset(b+65,'a',64);
    return (int)n;
}
int64_t esp_timer_get_time(void){return 1;}
int nvs_open(const char *s,int mode,nvs_handle_t *h){(void)s;(void)mode;(void)h;return -1;}
void nvs_close(nvs_handle_t h){(void)h;}
bool meeting_mgmt_nvs_bind(nvs_handle_t *h,meeting_mgmt_io *io){(void)h;(void)io;return false;}
void meeting_migration_bind(meeting_service_ctx *c,const meeting_migration_io *io){c->migration=io;}
meeting_mgmt_result meeting_mgmt_load(const meeting_mgmt_io *io,meeting_mgmt_record *key)
{
    (void)io;
    *key=(meeting_mgmt_record){.generation=1,.state=MEETING_MGMT_ACTIVE,.device_id={3}};
    return MEETING_MGMT_OK;
}
void meeting_mgmt_clear(meeting_mgmt_record *k){memset(k,0,sizeof(*k));}
int meeting_migration_begin(meeting_service_ctx *c,meeting_migration_proof *out)
{(void)c;*out=p;return 0;}
int meeting_migration_query(meeting_service_ctx *c,const uint8_t *nonce,meeting_migration_proof *out)
{*out=p;return c->migration->auth(NULL,p.generation,nonce);}
int meeting_migration_confirm(meeting_service_ctx *c,const uint8_t *nonce,const meeting_migration_proof *o)
{confirmed++;return c->migration->auth(NULL,o->generation,nonce);}
int meeting_migration_ack(meeting_service_ctx *c,const uint8_t *n,const uint8_t *op,uint32_t g)
{(void)c;(void)n;(void)op;(void)g;return -1;}
int meeting_service_legacy_public(const uint8_t *digest,meeting_legacy_public *out)
{(void)digest;*out=(meeting_legacy_public){.origin="https://unit.test"};return 0;}
int meeting_migration_usb_snapshot(meeting_service_ctx *c,meeting_migration_proof *out)
{*out=p;return c->migration->usb(NULL);}
int meeting_migration_rotate(meeting_service_ctx *c,const meeting_migration_proof *a,
    const uint8_t *op,const char *key,bool ledger,meeting_migration_proof *out)
{
    assert(!c->migration->usb(NULL) && ledger && *op==2 && strlen(key)==64 && *key=='a');
    *out=*a;out->generation++;rotated++;return 0;
}
static int read_missing(void *u,unsigned k,uint8_t *b,size_t *n)
{(void)u;(void)k;(void)b;(void)n;return 1;}
static int hash(void *u,const uint8_t *b,size_t n,uint8_t *out)
{(void)u;assert(n==622 && !memcmp(b,"MSP2",4));memset(out,4,32);return 0;}
static int random_bytes(void *u,uint8_t *b){(void)u;memset(b,5,16);return 0;}
static uint64_t now(void *u){(void)u;return 10;}
int main(void)
{
    meeting_migration_io io={0};
    meeting_service_ctx c={.read=read_missing,.migration=&io,.digest=hash,.random=random_bytes,.now_ms=now};
    meeting_pairing_token t={.session=3,.generation=5};
    uint8_t request[74]={'M','S','E','1',4,0,5,[22]=3,[38]=1},reply[109];
    size_t n=sizeof(reply);
    for(unsigned page=0;page<8;page++){
        request[5]=page;
        assert(!meeting_service_station_ble(&c,t,request,sizeof(request),reply,&n) && reply[4]==17);
        assert(reply[21]==page && reply[22]==8 && reply[5]==5);
        if(!page) assert(!memcmp(reply+23,"MSP2",4));
        request[4]=1;
    }
    request[4]=2;request[5]=0;
    assert(!meeting_service_station_ble(&c,t,request,sizeof(request),reply,&n) && reply[4]==23);
    memset(request+42,4,32);
    t.generation++;
    assert(meeting_service_station_ble(&c,t,request,sizeof(request),reply,&n) && !confirmed);
    t.generation--;
    assert(!meeting_service_station_ble(&c,t,request,sizeof(request),reply,&n) && reply[4]==19);
    assert(confirmed==1);
    assert(!meeting_service_station_ble(&c,t,request,sizeof(request),reply,&n) && reply[4]==23);
    assert(meeting_service_station_usb(&c) && rotated==1 && sent==1286 && !memcmp(stream+643,"MUR1\n",5));
    authorized=false;
    assert(!meeting_service_station_usb(&c) && rotated==1);
    return 0;
}

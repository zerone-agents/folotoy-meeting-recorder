#include "meeting_service_station.h"
#include "meeting_service_migration.h"
#include "meeting_service_legacy.h"
#include "meeting_service_slots.h"
#include "meeting_pairing_ble.h"
#include "sdkconfig.h"
#include <string.h>

enum { PACKET=74, RECEIPT=109, PAGE=86, PAGES=8, PUBLIC_SIZE=622 };

/* Byte offsets are shared with meeting_service_station.py. The USB and
 * authenticated BLE receipts contain no token or private management key. */
static void put(uint8_t *b,uint64_t v,unsigned n)
{
    while(n--){*b++=(uint8_t)v;v>>=8;}
}
static uint32_t read32(const uint8_t *b)
{
    return b[0]|((uint32_t)b[1]<<8)|((uint32_t)b[2]<<16)|((uint32_t)b[3]<<24);
}
static int encode(const meeting_migration_proof *p,uint8_t b[PUBLIC_SIZE])
{
    meeting_legacy_public fields;
    if(meeting_service_legacy_public(p->source.digest,&fields)) return -1;
    memcpy(b,"MSP2",4);
    b[4]=p->stage;b[5]=p->rotation;b[6]=p->rotation_stage;b[7]=p->source.version;
    memcpy(b+8,p->installation,16);
    memcpy(b+24,p->migration,16);
    memcpy(b+40,p->source.management_id,16);
    put(b+56,p->generation,4);
    put(b+60,p->original_generation,4);
    put(b+64,p->source.floor,8);
    put(b+72,p->rotation_floor,8);
    memcpy(b+80,p->source.digest,32);
    memcpy(b+112,p->source.hardware,32);
    memcpy(b+144,p->source.credential,32);
    memcpy(b+176,p->source.anchor,32);
    memcpy(b+208,p->source.pending,32);
    memcpy(b+240,p->operation,16);
    memcpy(b+256,p->fingerprint,32);
    memcpy(b+288,fields.origin,201);
    memcpy(b+489,fields.device_id,101);
    memcpy(b+590,fields.ca,32);
    return 0;
}

typedef struct {
    meeting_pairing_token token;
    uint8_t nonce[16],raw[PUBLIC_SIZE],hash[32];
    meeting_migration_proof proof;
    unsigned next;
    uint64_t started;
} enrollment;
static enrollment session;

static int auth(void *u,uint32_t g,const uint8_t *nonce)
{
    (void)u;
    return g!=session.proof.generation || memcmp(nonce,session.nonce,16) ||
           !meeting_pairing_ble_session_valid(session.token);
}
static int denied(void *u){(void)u;return -1;}

static int begin(meeting_service_ctx *c,meeting_pairing_token token,const uint8_t *b)
{
    session=(enrollment){.token=token,.started=c->now_ms(c->user)};
    memcpy(session.nonce,b+6,16);
    session.proof.generation=read32(b+38);
    meeting_mgmt_record key;
    bool ok=meeting_mgmt_load(&c->migration->management,&key)==MEETING_MGMT_OK &&
        key.state==MEETING_MGMT_ACTIVE && key.generation==session.proof.generation &&
        !memcmp(key.device_id,b+22,16);
    meeting_mgmt_clear(&key);
    if(!ok || auth(NULL,session.proof.generation,b+6)) return -1;
    if(b[4]==4){
        /* Explicit enrollment only. Existing history must always be queried
         * rather than regenerated, including a lost registration receipt. */
        uint8_t byte;
        size_t size=1;
        int rc=c->read(c->storage,SERVICE_MIGRATION,&byte,&size);
        if(rc==1){
            meeting_migration_proof initial;
            if(meeting_migration_begin(c,&initial)) return -1;
        }
    }
    meeting_migration_proof proof;
    if(meeting_migration_query(c,b+6,&proof) || memcmp(proof.source.management_id,b+22,16) ||
       encode(&proof,session.raw) || c->digest(c->user,session.raw,PUBLIC_SIZE,session.hash)) return -1;
    session.proof=proof;
    return 0;
}

int meeting_service_station_ble(meeting_service_ctx *ctx,meeting_pairing_token token,
    const uint8_t *b,size_t n,uint8_t *out,size_t *size)
{
    static const uint8_t zero[16]={0};
    if(!ctx || !ctx->migration || !ctx->digest || !ctx->now_ms || !b || n!=PACKET ||
       memcmp(b,"MSE1",4) || !memcmp(b+6,zero,16) || !out || !size || *size<RECEIPT ||
       !meeting_pairing_ble_session_valid(token)) return MEETING_SERVICE_INVALID;
    meeting_service_ctx c=*ctx;
    meeting_migration_io io=*ctx->migration;
    io.auth=auth;
    io.usb=denied;
    meeting_migration_bind(&c,&io);
    memset(out,0,RECEIPT);
    *size=RECEIPT;
    memcpy(out,"MSR1",4);
    out[4]=MEETING_SERVICE_MAINTENANCE;
    memcpy(out+5,b+6,16);
    out[21]=b[5];out[22]=PAGES;
    bool read=b[4]==1 || b[4]==4;
    if(read && !b[5] && begin(&c,token,b)) return 0;
    if(session.token.generation!=token.generation || session.token.session!=token.session ||
       memcmp(b+22,session.proof.source.management_id,16) || auth(NULL,read32(b+38),b+6) ||
       c.now_ms(c.user)-session.started>=60000) return 0;
    if(read){
        if(b[5]>=PAGES || b[5]!=session.next) return 0;
        size_t offset=b[5]*PAGE;
        size_t len=PUBLIC_SIZE-offset;
        memcpy(out+23,session.raw+offset,len<PAGE?len:PAGE);
        out[4]=MEETING_SERVICE_PENDING;
        session.next++;
    }else if(!b[5] && session.next==PAGES && !memcmp(b+42,session.hash,32)){
        if(b[4]==2 && !meeting_migration_confirm(&c,b+6,&session.proof)) out[4]=MEETING_SERVICE_COMMITTED;
        if(b[4]==3 && !meeting_migration_ack(&c,b+6,session.proof.operation,session.proof.generation))
            out[4]=MEETING_SERVICE_ACKED;
        memcpy(out+23,session.hash,32);
        session=(enrollment){0};
    }
    return 0;
}

#if CONFIG_MEETING_AGENT_MGMT_PROVISION
#include "driver/usb_serial_jtag.h"
#include "freertos/FreeRTOS.h"
#include "esp_timer.h"
#include "meeting_commission.h"
#include "meeting_management_credential_nvs.h"

static int physical(void *u)
{
    (void)u;
    return meeting_commission_allowed() && usb_serial_jtag_is_connected()?0:-1;
}
static bool write_key(void *u,const uint8_t *data)
{
    nvs_handle_t h;
    if(physical(u) || nvs_open("meeting_mgmt",NVS_READWRITE,&h)!=ESP_OK) return false;
    meeting_mgmt_io io;
    bool ok=meeting_mgmt_nvs_bind(&h,&io) && io.write_sync(io.ctx,data);
    nvs_close(h);
    return ok;
}
static bool send_bytes(const uint8_t *b,size_t n)
{
    while(n){
        size_t chunk=n>128?128:n;
        if(usb_serial_jtag_write_bytes(b,chunk,pdMS_TO_TICKS(1000))!=(int)chunk) return false;
        b+=chunk;
        n-=chunk;
    }
    return true;
}
static bool receive_bytes(uint8_t *b,size_t n)
{
    int64_t deadline=esp_timer_get_time()+60000000;
    while(n && esp_timer_get_time()<deadline){
        if(!usb_serial_jtag_is_connected()) return false;
        int got=usb_serial_jtag_read_bytes(b,n,pdMS_TO_TICKS(100));
        if(got<0 || (size_t)got>n) return false;
        b+=got;
        n-=(size_t)got;
    }
    return !n;
}

bool meeting_service_station_usb(meeting_service_ctx *ctx)
{
    if(!ctx || !ctx->migration || !ctx->random || !ctx->digest || physical(NULL)) return false;
    meeting_service_ctx c=*ctx;
    meeting_migration_io io=*ctx->migration;
    io.usb=physical;
    io.auth=auth;
    io.management.write_sync=write_key;
    meeting_migration_bind(&c,&io);
    uint8_t nonce[16],raw[PUBLIC_SIZE],digest[32],packet[130]={0};
    meeting_migration_proof expected,receipt;
    bool ok=false;
    if(meeting_migration_usb_snapshot(&c,&expected) || encode(&expected,raw) ||
       c.digest(c.user,raw,sizeof(raw),digest) || c.random(c.user,nonce) ||
       !send_bytes((const uint8_t *)"MUK1\n",5) || !send_bytes(nonce,16) || !send_bytes(raw,sizeof(raw)) ||
       !receive_bytes(packet,129) || memcmp(packet,nonce,16) || memcmp(packet+16,digest,32) ||
       packet[64]>1) goto done;
    if(!memcmp(expected.operation,packet+48,16)){
        if(expected.rotation>=MEETING_ROTATION_RECEIPT) expected.generation--;
        expected.stage=expected.rotation_stage;
        expected.source.floor=expected.rotation_floor;
    }
    if(!meeting_migration_rotate(&c,&expected,packet+48,(char *)packet+65,packet[64],&receipt) &&
       !encode(&receipt,raw) && send_bytes((const uint8_t *)"MUR1\n",5) &&
       send_bytes(nonce,16) && send_bytes(raw,sizeof(raw))) ok=true;
done:
    for(size_t i=0;i<sizeof(packet);i++) ((volatile uint8_t *)packet)[i]=0;
    return ok;
}
#else
bool meeting_service_station_usb(meeting_service_ctx *ctx){(void)ctx;return false;}
#endif

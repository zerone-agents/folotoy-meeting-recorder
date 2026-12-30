#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include "meeting_destination_command.h"
#include "meeting_destination.h"
#include "meeting_service_slots.h"
#include "meeting_runtime.h"
#include "meeting_service_device.h"
#include "meeting_management_credential_nvs.h"
#include "sc_store.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static service_pointer pointer;
static meeting_service_request prep;
static bool prepared,live=true,locked;
static uint8_t reply[109],command[205];
static meeting_snapshot snap={.meeting_id={3},.source_sha256={4},.valid_end=1024};
static meeting_config_ble_inbox box;

static int acquire(void *u){(void)u;assert(!locked);locked=true;return 0;}
static void release(void *u){(void)u;assert(locked);locked=false;}
void meeting_service_device_context(meeting_service_ctx *c)
{*c=(meeting_service_ctx){.lock=acquire,.unlock=release};}
bool meeting_service_busy(void){return false;}
bool meeting_pairing_ble_session_valid(meeting_pairing_token t){return live&&t.generation==1;}
bool meeting_config_ble_reply(meeting_config_ble_inbox *b,meeting_pairing_token t,const uint8_t *data,size_t n)
{assert(b==&box&&t.session==1&&n==109);memcpy(reply,data,n);return true;}
int service_read_pointer(meeting_service_ctx *c,service_pointer *p){(void)c;*p=pointer;return 0;}
int service_read_prep(meeting_service_ctx *c,meeting_service_request *p){(void)c;*p=prep;return prepared?0:1;}
bool meeting_runtime_maintenance_acquire(void){return true;}
bool meeting_runtime_maintenance_release(void){return true;}
void vTaskDelay(unsigned ticks){(void)ticks;}
esp_err_t nvs_open(const char *s,int mode,nvs_handle_t *h){(void)s;(void)mode;*h=1;return ESP_OK;}
void nvs_close(nvs_handle_t h){(void)h;}
bool meeting_mgmt_nvs_bind(nvs_handle_t *h,meeting_mgmt_io *io){(void)h;(void)io;return true;}
meeting_mgmt_result meeting_mgmt_load(const meeting_mgmt_io *io,meeting_mgmt_record *out)
{(void)io;*out=(meeting_mgmt_record){.state=MEETING_MGMT_ACTIVE,.generation=1,.device_id={2}};return MEETING_MGMT_OK;}
void meeting_mgmt_clear(meeting_mgmt_record *r){memset(r,0,sizeof(*r));}
size_t sc_store_list_range(size_t start,sc_file_entry_t *out,size_t cap)
{assert(cap==1);*out=(sc_file_entry_t){.file_id=7,.size=160};return start?0:1;}
bool sc_store_record_time(uint32_t id,bool *present,int64_t *epoch,uint8_t *trust)
{(void)id;*present=false;*epoch=0;*trust=0;return true;}
FILE *sc_store_upload_acquire(uint32_t id){return id==7?stdin:NULL;}
esp_err_t sc_store_upload_release(FILE *f){assert(f==stdin);return ESP_OK;}
esp_err_t sc_store_prepare_snapshot(uint32_t id,meeting_snapshot *s,meeting_cancel_fn cancelled,void *ctx)
{assert(id==7&&!cancelled(ctx));*s=snap;return ESP_OK;}

static void send(unsigned op,unsigned status)
{
    command[4]=op;
    memset(reply,0,sizeof(reply));
    assert(meeting_destination_receive(&box,(meeting_pairing_token){1,1},command,sizeof(command)));
    assert(!memcmp(reply,"MSR1",4)&&reply[4]==status&&reply[5]==9&&!locked);
}
int main(void)
{
    char path[]="/tmp/commands.XXXXXX";
    assert(mkdtemp(path)&&!chdir(path));
    memcpy(command,"MDC1",4);
    command[5]=9;command[21]=1;command[37]=2;command[53]=1;command[57]=1;command[65]=8;
    pointer=(service_pointer){.state=SERVICE_BOUND,.generation=1,.acked=true,.digest={8},
        .last={.installation_id={1},.management_id={2},.management_generation=1}};
    assert(meeting_destination_freeze(7,snap.meeting_id));
    meeting_destination_activate(1,pointer.digest);
    send(1,19);assert(reply[21]==7);
    command[97]=7;
    send(2,19);assert(reply[21]==7&&reply[49]==3&&reply[65]==4);
    command[109]=3;command[125]=5;command[141]=4;
    command[21]=2;send(3,23);command[21]=1;
    command[141]=6;send(3,23);command[141]=4;
    send(3,19);send(3,19);
    meeting_snapshot wire;
    uint8_t hash[32]={6};
    assert(meeting_destination_view(7,&snap,&wire)&&wire.meeting_id[0]==5);
    assert(meeting_destination_track(7,&wire,hash));
    memset(command+97,0,sizeof(command)-97);
    send(4,19);assert(reply[21]==7&&reply[41]==5&&reply[57]==6);
    command[97]=7;command[109]=3;command[125]=5;command[141]=6;command[173]=7;command[189]=8;
    send(5,23);
    prepared=true;
    prep=(meeting_service_request){.attempt={.id={7},.action=4,.generation=1,.baseline={8}},.session={8}};
    assert(!meeting_destination_ready(&prep));
    command[189]=9;send(5,23);command[189]=8;
    send(5,19);assert(meeting_destination_ready(&prep));
    prep.attempt.id[0]++;assert(!meeting_destination_ready(&prep));
    prep.attempt.id[0]--;
    prepared=false;
    command[101]=1;
    send(6,23);
    pointer.generation=2;command[57]=2;pointer.digest[0]=9;command[65]=9;
    meeting_destination_activate(2,pointer.digest);
    command[141]=7;send(6,23);command[141]=6;
    send(6,19);send(6,19);
    assert(meeting_destination_retirable(1)&&!meeting_destination_current(7));
    meeting_destination_retire(7);
    assert(!chdir("/")&&!rmdir(path));
}

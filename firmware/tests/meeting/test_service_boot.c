#include "meeting_service_boot.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    meeting_wifi_slot slot[2];
    meeting_wifi_pointer pointer;
    meeting_first_log log;
    int legacy, error, writes, fail, started, stopped;
    bool ip;
} fixture;
static int read_slot(void *v,unsigned i,meeting_wifi_slot *s){
    fixture *f=v; if(f->error==(int)i+1)return -1;
    *s=f->slot[i];return !s->generation;
}
static bool write_slot(void *v,unsigned i,const meeting_wifi_slot *s){
    fixture *f=v;assert(i==0&&f->ip);f->slot[i]=*s;return ++f->writes!=f->fail;
}
static bool erase(void *v,unsigned i){
    fixture *f=v;assert(!i&&!f->pointer.generation);memset(f->slot,0,sizeof(f->slot[0]));return true;
}
static int read_pointer(void *v,meeting_wifi_pointer *p){
    fixture *f=v;if(f->error==3)return -1;
    *p=f->pointer;return !p->generation;
}
static bool write_pointer(void *v,const meeting_wifi_pointer *p){
    fixture *f=v;assert(!p->slot&&p->generation==1);f->pointer=*p;return ++f->writes!=f->fail;
}
static int load(void *v,meeting_first_log *log){
    fixture *f=v;if(f->error==4)return -1;
    *log=f->log;return !log->status;
}
static bool save(void *v,const meeting_first_log *log){
    fixture *f=v;f->log=*log;return ++f->writes!=f->fail;
}
static int legacy(void *v){return ((fixture *)v)->legacy;}
static bool hash(void *v,const uint8_t *in,size_t n,uint8_t out[32]){
    (void)v;assert(!memcmp(in,"MFIRST0",7));memset(out,0,32);
    for(size_t i=0;i<n;i++)out[i%32]^=in[i];
    return true;
}
static bool start(void *v,const char *ssid,const char *password){
    fixture *f=v;assert(!strcmp(ssid,"net")&&!strcmp(password,"password"));
    assert(f->log.status==17&&!f->slot[0].generation);f->started++;return true;
}
static bool stop(void *v){((fixture *)v)->stopped++;return true;}
static bool ip(void *v){return ((fixture *)v)->ip;}
static meeting_wifi_command command={.kind=MEETING_WIFI_COMMAND_FIRST,.operation_id={1},.ssid="net",.password="password"};
static meeting_service_boot_context boot(fixture *f){
    return (meeting_service_boot_context){.ctx=f,.slots={f,read_slot,write_slot,read_pointer,write_pointer,erase},
        .legacy=legacy,.load=load,.save=save,.hash=hash};
}
static void test_blank_offline(void){
    fixture f={.legacy=1};meeting_service_boot_context b=boot(&f);
    assert(!meeting_service_boot_restore(&b)&&b.blank&&!f.started&&!f.writes);
    for(int i=1;i<=4;i++){f.error=i;assert(meeting_service_boot_restore(&b)&&!b.blank);}
    f.error=0;f.legacy=-1;assert(meeting_service_boot_restore(&b));
    f.legacy=0;assert(!meeting_service_boot_restore(&b)&&!b.blank);
    f.legacy=1;b.switch_present=true;assert(meeting_service_boot_restore(&b));b.switch_present=false;
    for(int i=0;i<2;i++){
        f.slot[i].generation=1;assert(meeting_service_boot_restore(&b)&&!b.blank);
        f.slot[i].generation=0;
    }
    assert(!f.writes);
}
static void test_first_wifi(void){
    for(int fail=0;fail<=4;fail++){
        fixture f={.legacy=1,.fail=fail,.ip=true};meeting_service_boot_context b=boot(&f);
        meeting_wifi_trial_io radio={&f,start,stop,ip};
        assert(!meeting_service_boot_restore(&b));
        if(!meeting_wifi_first_apply(&b,&command)){
            assert(meeting_wifi_first_start(&b,&radio,0)==MEETING_OP_RUNNING);
            assert(meeting_wifi_first_poll(&b,1,false)==(fail?MEETING_OP_STORAGE_ERROR:MEETING_OP_COMPLETE));
            assert(f.stopped==1);
        }else assert(fail==1);
        b=boot(&f);assert(!meeting_service_boot_restore(&b));
        bool committed=!fail||fail>=3;
        assert(b.blank!=committed&&f.log.status==(committed?19:20));
        assert(f.slot[0].generation==committed&&!f.slot[1].generation&&f.pointer.generation==committed);
        assert(meeting_wifi_first_apply(&b,&command));
    }
    fixture f={.legacy=1};meeting_service_boot_context b=boot(&f);
    meeting_wifi_trial_io radio={&f,start,stop,ip};
    assert(!meeting_service_boot_restore(&b)&&!meeting_wifi_first_apply(&b,&command));
    assert(meeting_wifi_first_start(&b,&radio,0)==MEETING_OP_RUNNING);
    assert(meeting_wifi_first_poll(&b,59999,false)==MEETING_OP_RUNNING);
    assert(meeting_wifi_first_poll(&b,60000,false)==MEETING_OP_ROLLED_BACK);
    assert(!f.pointer.generation&&!f.slot[0].generation&&f.stopped==1);
    meeting_wifi_operation op={.first=&b};
    meeting_wifi_command ack={.kind=MEETING_WIFI_COMMAND_ACK,.operation_id={1}},next=command;
    next.operation_id[0]=2;
    assert(meeting_wifi_first_apply(&b,&next));
    assert(meeting_wifi_first_dispatch(&op,&ack)==24);
    assert(!meeting_wifi_first_apply(&b,&next));
    assert(meeting_wifi_first_start(&b,&radio,100)==MEETING_OP_RUNNING);
    f.ip=true;assert(meeting_wifi_first_poll(&b,101,true)==MEETING_OP_ROLLED_BACK);
    assert(!f.pointer.generation&&meeting_wifi_first_dispatch(&op,&command)==20);
    meeting_wifi_command conflict=command;
    conflict.password[0]='P';
    assert(meeting_wifi_first_dispatch(&op,&conflict)==23);
    f.log.count=MEETING_FIRST_HISTORY+1;
    assert(meeting_service_boot_restore(&b)==MEETING_BOOT_STORAGE);
    assert(meeting_wifi_first_dispatch(&op,&command)==23);
}
static void test_corrupt_slot(void){
    fixture f={.legacy=1,.fail=2,.ip=true};meeting_service_boot_context b=boot(&f);
    meeting_wifi_trial_io radio={&f,start,stop,ip};
    assert(!meeting_service_boot_restore(&b)&&!meeting_wifi_first_apply(&b,&command));
    assert(meeting_wifi_first_start(&b,&radio,0)==MEETING_OP_RUNNING);
    assert(meeting_wifi_first_poll(&b,1,false)==MEETING_OP_STORAGE_ERROR);
    f.slot[0].password[0]='P';
    b=boot(&f);
    assert(meeting_service_boot_restore(&b)==MEETING_BOOT_STORAGE&&!b.blank&&f.slot[0].generation==1);
    f.pointer.generation=1;
    assert(meeting_service_boot_restore(&b)==MEETING_BOOT_STORAGE&&!b.blank&&f.slot[0].generation==1);
    f.slot[0].password[0]='p';f.pointer.slot=1;
    assert(meeting_service_boot_restore(&b)==MEETING_BOOT_STORAGE);
    f.pointer.slot=0;
    assert(!meeting_service_boot_restore(&b)&&f.log.status==19);
    f.pointer.generation=0;
    assert(meeting_service_boot_restore(&b)==MEETING_BOOT_STORAGE&&!b.blank);
}
int main(void){test_blank_offline();test_first_wifi();test_corrupt_slot();puts("service boot: PASS");}

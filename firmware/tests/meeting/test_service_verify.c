#include "meeting_service_verify.h"
#include <assert.h>
#include <string.h>
static uint64_t now=5000;
static int64_t floor_value, proof=1800000000;
static int phase, calls;
static uint64_t tick(void *p){(void)p;return now;}
static int floor_read(void *p,int64_t *t){(void)p;*t=floor_value;return floor_value?0:1;}
static bool permitted(void *p,const meeting_service_request *r){(void)p;return r->permit[0]==9;}
static bool signed_time(void *p,const meeting_service_request *r,int64_t *out){
    (void)p;(void)r;*out=proof;return true;
}
static bool identity(void *p,const meeting_service_request *r,int64_t t){
    (void)p;(void)r;assert(t==proof);calls++;
    if(phase==1)now+=60001;
    if(phase==2)floor_value=proof+1;
    return phase!=3;
}
int main(void){
    meeting_service_verifier v={.now_ms=tick,.floor=floor_read,.permit=permitted,
        .proof=signed_time,.identity=identity,.authorized_ms=5000};
    meeting_service_request r={.op=MEETING_SERVICE_AUTHORIZE,.utc=1800000000,
        .attempt.action=MEETING_SERVICE_FIRST,.permit={9}};
    int64_t epoch=0;
    assert(!meeting_service_verify_candidate(&v,&r,&epoch)&&epoch==proof&&!floor_value);
    epoch=0;r.permit[0]=0;
    assert(meeting_service_verify_candidate(&v,&r,&epoch));
    r.permit[0]=9;proof+=61;
    assert(meeting_service_verify_candidate(&v,&r,&epoch));
    proof--;now+=60001;
    assert(meeting_service_verify_candidate(&v,&r,&epoch)&&calls==1);
    now=5000;phase=1;
    assert(meeting_service_verify_candidate(&v,&r,&epoch)&&!epoch);
    now=5000;phase=0;r.attempt.action=MEETING_SERVICE_SWITCH;
    assert(meeting_service_verify_candidate(&v,&r,&epoch)); /* lost floor */
    floor_value=proof-10;
    assert(!meeting_service_verify_candidate(&v,&r,&epoch)&&epoch==proof);
    phase=3;epoch=0;
    assert(meeting_service_verify_candidate(&v,&r,&epoch)&&!epoch);
    phase=2;
    assert(meeting_service_verify_candidate(&v,&r,&epoch)&&!epoch);
    return 0;
}

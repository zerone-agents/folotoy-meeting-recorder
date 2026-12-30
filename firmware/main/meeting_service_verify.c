#include "meeting_service_verify.h"

static bool within_epoch(int64_t t){return t>=1735689600LL&&t<=4102444800LL;}

static bool eligible(const meeting_service_verifier *v,const meeting_service_request *r,
                     int64_t candidate,bool have_proof)
{
    int64_t floor=0;
    int state=v->floor(v->user,&floor);
    uint64_t now=v->now_ms(v->user);
    if(now<v->authorized_ms||now-v->authorized_ms>60000)return false;
    if(r->attempt.action!=MEETING_SERVICE_FIRST)
        return state==0&&within_epoch(floor)&&(!have_proof||candidate>=floor);
    if(state!=1||!v->permit||!v->permit(v->user,r)||r->utc>4102444800ULL||
       !within_epoch((int64_t)r->utc))return false;
    int64_t expected=(int64_t)r->utc+(int64_t)((now-v->authorized_ms)/1000);
    return !have_proof||(candidate>=expected-60&&candidate<=expected+60);
}

int meeting_service_verify_candidate(const meeting_service_verifier *v,
    const meeting_service_request *r,int64_t *out)
{
    if(!v||!v->now_ms||!v->floor||!v->proof||!v->identity||!out||!r||
       r->op!=MEETING_SERVICE_AUTHORIZE||r->attempt.action<MEETING_SERVICE_FIRST||
       r->attempt.action>MEETING_SERVICE_SWITCH)return MEETING_SERVICE_INVALID;
    int64_t candidate=0;
    if(!eligible(v,r,0,false)||!v->proof(v->user,r,&candidate)||!within_epoch(candidate)||
       !eligible(v,r,candidate,true)||!v->identity(v->user,r,candidate)||
       !eligible(v,r,candidate,true))return MEETING_SERVICE_INVALID;
    *out=candidate;
    return MEETING_SERVICE_OK;
}

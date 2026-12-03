#include "meeting_record_timing.h"
#include <string.h>
#define MIN_EPOCH 1735689600LL
#define MAX_EPOCH 4102444800LL
void meeting_record_timing_reset(meeting_record_timing *clock)
{if(clock)memset(clock,0,sizeof(*clock));}
bool meeting_record_timing_begin(meeting_record_timing *clock,uint32_t id,uint64_t generation,
                                 bool trusted,int64_t epoch,uint64_t mono)
{
    if(!clock||!id||!generation||(trusted&&(epoch<MIN_EPOCH||epoch>MAX_EPOCH)))return false;
    meeting_record_timing_reset(clock);
    clock->file_id=id;clock->generation=generation;clock->start_ms=mono;
    if(trusted){clock->time.recorded_at_present=true;clock->time.recorded_at=epoch;clock->time.time_trust=2;}
    return true;
}
static bool owns(const meeting_record_timing *clock,uint32_t id,uint64_t generation)
{return clock&&id&&generation&&clock->file_id==id&&clock->generation==generation;}
bool meeting_record_timing_freeze(meeting_record_timing *clock,uint32_t id,uint64_t generation,
                                  uint64_t mono,meeting_recording_time *out)
{
    if(!out||!owns(clock,id,generation))return false;
    if(!clock->frozen){
        clock->frozen=true;
        if(clock->time.recorded_at_present&&mono>=clock->start_ms){
            uint64_t elapsed=(mono-clock->start_ms)/1000;
            if(elapsed<=(uint64_t)(MAX_EPOCH-clock->time.recorded_at)){
                clock->time.ended_at_present=true;
                clock->time.ended_at=clock->time.recorded_at+(int64_t)elapsed;
            }
        }
    }
    *out=clock->time;return true;
}
bool meeting_record_timing_resume(meeting_record_timing *clock,uint32_t id,uint64_t generation)
{
    if(!owns(clock,id,generation))return false;
    clock->frozen=false;clock->time.ended_at_present=false;clock->time.ended_at=0;return true;
}

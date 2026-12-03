#include "meeting_record_timing.h"
#include <assert.h>
#include <string.h>
int main(void)
{
    meeting_record_timing clock={0};meeting_recording_time time={0},saved;
    assert(meeting_record_timing_begin(&clock,7,1,true,1796000000LL,1000));
    assert(meeting_record_timing_freeze(&clock,7,1,381000,&time));
    assert(time.recorded_at_present&&time.recorded_at==1796000000LL&&time.time_trust==2);
    assert(time.ended_at_present&&time.ended_at==1796000380LL);saved=time;
    assert(meeting_record_timing_freeze(&clock,7,1,501000,&time)&&!memcmp(&time,&saved,sizeof time));
    assert(!meeting_record_timing_freeze(&clock,7,2,501000,&time));
    assert(!meeting_record_timing_resume(&clock,8,1));
    assert(meeting_record_timing_resume(&clock,7,1));
    assert(meeting_record_timing_freeze(&clock,7,1,601000,&time)&&time.ended_at==1796000600LL);
    assert(meeting_record_timing_begin(&clock,8,2,false,0,1000));
    assert(!meeting_record_timing_freeze(&clock,7,1,701000,&time));
    assert(meeting_record_timing_freeze(&clock,8,2,701000,&time));
    assert(!time.recorded_at_present&&!time.ended_at_present&&time.recorded_at==0&&time.ended_at==0);
    assert(meeting_record_timing_begin(&clock,9,3,true,1796000000LL,2000));
    assert(meeting_record_timing_freeze(&clock,9,3,1000,&time)&&!time.ended_at_present);
    assert(meeting_record_timing_freeze(&clock,9,3,5000,&time)&&!time.ended_at_present);
    assert(meeting_record_timing_begin(&clock,9,4,true,4102444800LL,0));
    assert(meeting_record_timing_freeze(&clock,9,4,1000,&time)&&!time.ended_at_present);
    assert(meeting_record_timing_begin(&clock,9,5,true,1796000000LL,0));
    assert(meeting_record_timing_freeze(&clock,9,5,3600000,&time)&&time.ended_at==1796003600LL);
    meeting_record_timing_reset(&clock);
    assert(!meeting_record_timing_freeze(&clock,9,5,3600001,&time));
    assert(!meeting_record_timing_begin(&clock,0,1,true,1796000000LL,0));
    assert(!meeting_record_timing_begin(&clock,9,0,true,1796000000LL,0));
    assert(!meeting_record_timing_begin(&clock,9,1,true,42,0));
    return 0;
}

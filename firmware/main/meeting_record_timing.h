#pragma once
#include "meeting_recording_time.h"
typedef struct {
    uint32_t file_id;
    uint64_t generation;
    uint64_t start_ms;
    bool frozen;
    meeting_recording_time time;
} meeting_record_timing;
bool meeting_record_timing_begin(meeting_record_timing *,uint32_t file_id,uint64_t generation,
                                 bool trusted,int64_t epoch,uint64_t monotonic_ms);
bool meeting_record_timing_freeze(meeting_record_timing *,uint32_t file_id,uint64_t generation,
                                  uint64_t monotonic_ms,meeting_recording_time *out);
/* Call only after capture actually resumes, never on a failed start request. */
bool meeting_record_timing_resume(meeting_record_timing *,uint32_t file_id,uint64_t generation);
void meeting_record_timing_reset(meeting_record_timing *);

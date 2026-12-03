#pragma once
#include <stdbool.h>
#include <stdint.h>
/* Session timestamps, distinct from effective audio duration. Missing values
 * are always zero; only a trusted start can authorize a known session end. */
typedef struct {
    bool recorded_at_present;
    int64_t recorded_at;
    uint8_t time_trust;
    bool ended_at_present;
    int64_t ended_at;
} meeting_recording_time;

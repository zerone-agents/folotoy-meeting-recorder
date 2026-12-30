#pragma once
#include "meeting_service_txn.h"
#include "meeting_clock.h"

/* Only after the coordinator has checked the current session, deadline and
 * (for first use) the exact USB permit. Does not mutate either clock. */
int meeting_service_transport_verify(const meeting_service_request *r,uint64_t authorized_ms,
    const meeting_clock_io *clock,bool (*cancelled)(void *),void *user,uint64_t *floor);

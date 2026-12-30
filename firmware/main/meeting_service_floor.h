#pragma once
#include "meeting_service_txn.h"

/* Only in the USB maintenance build, after verifying the installation ledger,
 * physical identity and management readback. Ordinary firmware cannot mint. */
bool meeting_service_floor_provision(const uint8_t installation[16],const uint8_t management[16],
                                     uint64_t generation,const uint8_t permit[16]);
/* Under the service transaction lock. Stage only after time and TLS verification.
 * Finish only with a reread durable terminal pointer, including on recovery. */
bool meeting_service_permitted(const meeting_service_request *);
bool meeting_service_floor_stage(const meeting_service_request *,uint64_t floor);
int meeting_service_floor_finish(const meeting_service_attempt *,bool committed,uint64_t floor);

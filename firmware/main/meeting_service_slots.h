#pragma once
#include "meeting_service_txn.h"

enum { SERVICE_POINTER, SERVICE_PREP, SERVICE_SLOT0, SERVICE_SLOT1, SERVICE_MIGRATION };
enum { SERVICE_BLANK, SERVICE_LEGACY, SERVICE_BOUND, SERVICE_EMPTY };

typedef struct {
    uint8_t state, slot, active_id[16], digest[32];
    uint64_t generation, floor;
    bool committed, acked, migrated;
    meeting_service_attempt last;
} service_pointer;

int service_read_pointer(meeting_service_ctx *,service_pointer *);
int service_write_pointer(meeting_service_ctx *,const service_pointer *);
int service_read_prep(meeting_service_ctx *,meeting_service_request *);
int service_write_prep(meeting_service_ctx *,const meeting_service_request *);
int service_erase(meeting_service_ctx *,unsigned key);
int service_stage(meeting_service_ctx *,unsigned slot,const meeting_service_request *);
int service_check_slot(meeting_service_ctx *,unsigned slot,uint64_t gen,const uint8_t id[16],
                       const uint8_t digest[32],bool empty,uint8_t *out,size_t *size);
bool service_same(const meeting_service_attempt *,const meeting_service_attempt *);
uint32_t service_record_crc(const uint8_t *,size_t);

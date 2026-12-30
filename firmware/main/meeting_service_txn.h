#pragma once
#include "meeting_service_context.h"

enum { MEETING_SERVICE_PREPARE=1, MEETING_SERVICE_AUTHORIZE, MEETING_SERVICE_QUERY,
       MEETING_SERVICE_RECONCILE, MEETING_SERVICE_ACK, MEETING_SERVICE_CANCEL };
enum { MEETING_SERVICE_FIRST=1, MEETING_SERVICE_REBIND, MEETING_SERVICE_SWITCH, MEETING_SERVICE_CLEAR };
enum { MEETING_SERVICE_PENDING=17, MEETING_SERVICE_COMMITTED=19, MEETING_SERVICE_ABORTED=20,
       MEETING_SERVICE_UNKNOWN=22, MEETING_SERVICE_MAINTENANCE=23, MEETING_SERVICE_ACKED=24 };
enum { MEETING_SERVICE_OK, MEETING_SERVICE_INVALID, MEETING_SERVICE_UNCERTAIN, MEETING_SERVICE_FULL };
enum { MEETING_SERVICE_RESPONSE_SIZE=109, MEETING_SERVICE_HEADER_SIZE=212, MEETING_SERVICE_PAYLOAD_MAX=5080 };

typedef struct {
    uint8_t status, challenge[16], digest[32];
    meeting_service_attempt attempt;
    uint64_t generation, closed, floor;
    bool committed, legacy;
} meeting_service_result;

/* Only after externally verified provisioning or legacy import. Never
 * initialize based on a missing pointer during normal boot. */
int meeting_service_initialize(meeting_service_ctx *,const uint8_t installation_id[16],
    const uint8_t management_id[16],uint64_t management_generation,const uint8_t *legacy_digest,uint64_t floor);
int meeting_service_step(meeting_service_ctx *,const meeting_service_request *,meeting_service_result *);
int meeting_service_recover(meeting_service_ctx *);
int meeting_service_decode(const uint8_t *,size_t,meeting_service_request *);
int meeting_service_encode(const meeting_service_request *,const meeting_service_result *,
                           uint8_t out[MEETING_SERVICE_RESPONSE_SIZE]);
int meeting_service_active(meeting_service_ctx *,uint8_t *payload,size_t *size,meeting_service_result *);

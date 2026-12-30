#pragma once
#include "meeting_service_txn.h"
#include "meeting_management_credential.h"

enum { MEETING_MIGRATION_INTENT=1, MEETING_MIGRATION_PENDING, MEETING_MIGRATION_REGISTERED };
enum { MEETING_ROTATION_NONE, MEETING_ROTATION_INTENT, MEETING_ROTATION_RECEIPT, MEETING_ROTATION_ACKED };

typedef struct {
    uint8_t version, management_id[16], digest[32], hardware[32], credential[32], anchor[32], pending[32];
    uint64_t floor;
} meeting_migration_source;

typedef struct {
    meeting_migration_source source;
    uint8_t installation[16], migration[16], operation[16], fingerprint[32];
    uint32_t generation, original_generation;
    uint8_t stage, rotation, rotation_stage;
    uint64_t rotation_floor;
} meeting_migration_proof;

typedef struct meeting_migration_io {
    /* Reads must reopen the identity namespace after any ambiguous write. */
    meeting_mgmt_io management;
    /* Verify original v1/v2 binding, matched anchor, hardware/layout and
     * installation history. Bind pending work by stable IDs without tokens. */
    int (*source)(void *,meeting_migration_source *);
    /* Confirm physical authorization, closed BLE and drained sessions. */
    int (*usb)(void *);
    /* Validate the authenticated channel and fresh nonce under the same lock. */
    int (*auth)(void *,uint32_t generation,const uint8_t nonce[16]);
} meeting_migration_io;

void meeting_migration_bind(meeting_service_ctx *,const meeting_migration_io *);
int meeting_migration_begin(meeting_service_ctx *,meeting_migration_proof *);
int meeting_migration_recover(meeting_service_ctx *);
int meeting_migration_query(meeting_service_ctx *,const uint8_t nonce[16],meeting_migration_proof *);
int meeting_migration_confirm(meeting_service_ctx *,const uint8_t nonce[16],const meeting_migration_proof *pending);
/* USB only. ledger_present means an authenticated matching pending or
 * registered row, never just a nonempty database. */
int meeting_migration_rotate(meeting_service_ctx *,const meeting_migration_proof *expected,
    const uint8_t operation[16],const char *secret_hex,bool ledger_present,meeting_migration_proof *receipt);
int meeting_migration_ack(meeting_service_ctx *,const uint8_t nonce[16],const uint8_t operation[16],uint32_t generation);
/* Read the existing intent even when the old key was lost and USB must
 * resume an interrupted replacement. Never creates a new installation. */
int meeting_migration_usb_snapshot(meeting_service_ctx *,meeting_migration_proof *);

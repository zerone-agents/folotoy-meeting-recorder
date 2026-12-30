#pragma once
#include "meeting_snapshot.h"

typedef struct {
    uint64_t generation;
    uint8_t digest[32];
} meeting_destination_target;

typedef struct {
    uint32_t file_id;
    bool complete;
    uint64_t source, generation;
    uint8_t recording[16], upload[16], origin[32], target[32], source_hash[32], projection[32];
} meeting_destination_record;

/* Activation, migration and handoff require the maintenance lock with uploads drained.
 * A null target disables uploads. Never infer ownership from the current hostname. */
void meeting_destination_activate(uint64_t generation,const uint8_t digest[32]);
uint64_t meeting_destination_generation(void);
bool meeting_destination_read(uint32_t file_id,meeting_destination_record *out);
bool meeting_destination_freeze(uint32_t file_id,const uint8_t recording[16]);
bool meeting_destination_allows(const meeting_destination_target *target,uint32_t file_id,uint64_t generation);
bool meeting_destination_current(uint32_t file_id);
bool meeting_destination_native(uint32_t file_id);
/* Caller pins the recording, checks deletion exclusion and validates its source hash.
 * Explicit unknown source is UINT64_MAX; zero means a known unbound capture. */
bool meeting_destination_migrate(uint32_t file_id,const meeting_snapshot *snapshot,uint64_t source,
    uint64_t generation,const uint8_t target[32],const uint8_t upload[16]);
bool meeting_destination_view(uint32_t file_id,const meeting_snapshot *snapshot,meeting_snapshot *wire);
bool meeting_destination_track(uint32_t file_id,const meeting_snapshot *wire,const uint8_t projection[32]);
/* Before changing the active pointer: save must durably hand off every old proof.
 * No callback means switching is refused while any remote outcome is uncertain. */
bool meeting_destination_handoff(uint64_t generation,
    bool (*save)(void *,const meeting_destination_record *),void *ctx);
bool meeting_destination_retirable(uint64_t generation);
bool meeting_destination_confirmable(uint32_t file_id,const meeting_snapshot *wire,const uint8_t projection[32]);
void meeting_destination_complete(uint32_t file_id);
void meeting_destination_retire(uint32_t file_id);

/* Transfer proofs stay distinct from the current destination even when a
 * file is migrated again. The transfer ID is the original binding attempt. */
bool meeting_destination_stage(const meeting_destination_record *r,const uint8_t attempt[16]);
bool meeting_destination_staged(const meeting_destination_record *r,const uint8_t attempt[16]);
bool meeting_destination_settle(uint32_t id,uint64_t generation,const uint8_t recording[16],
    const uint8_t upload[16],const uint8_t projection[32],const uint8_t attempt[16]);

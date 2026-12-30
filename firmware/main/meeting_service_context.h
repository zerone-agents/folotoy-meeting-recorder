#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint64_t sequence, generation, management_generation;
    uint8_t installation_id[16], management_id[16], id[16];
    uint8_t baseline[32], target[32], issuance_id[16], action;
} meeting_service_attempt;

typedef struct {
    meeting_service_attempt attempt;
    uint8_t op, session[16], challenge[16], permit[16];
    uint64_t utc;
    bool never_authorized;
    const uint8_t *payload;
    size_t payload_size;
} meeting_service_request;

typedef struct {
    void *user, *storage;
    const struct meeting_migration_io *migration;
    bool (*registered)(const void *ctx,const uint8_t installation[16],uint32_t generation);
    /* Status callbacks return 0 on success. read returns 1 for
     * absent records. write atomically replaces (size 0 deletes) one key.
     * Every read must reopen storage after ambiguous writes. */
    int (*read)(void *,unsigned,uint8_t *,size_t *);
    int (*write)(void *,unsigned,const uint8_t *,size_t);
    size_t (*available)(void *);
    size_t reserve_entries;
    int (*lock)(void *);
    void (*unlock)(void *);
    /* Verify authenticated session, operation preconditions and handoff.
     * Called again after candidate validation, immediately before commit. */
    int (*guard)(void *,const meeting_service_request *);
    int (*validate)(void *,const meeting_service_request *,uint64_t *floor);
    /* Idempotent post-commit floor and handoff, or aborted-attempt cleanup. */
    int (*finish)(void *,const meeting_service_attempt *,bool committed,uint64_t floor);
    int (*random)(void *,uint8_t challenge[16]);
    uint64_t (*now_ms)(void *);
    int (*digest)(void *,const uint8_t *,size_t,uint8_t out[32]);
    int (*legacy)(void *,const uint8_t digest[32]);
    int (*retire_legacy)(void *,const uint8_t baseline[32]);
    int (*retire)(void *,unsigned slot,uint64_t generation);
    uint8_t live_challenge[16];
    uint64_t started_ms;
} meeting_service_ctx;

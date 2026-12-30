#pragma once
#include "meeting_service_txn.h"

/* permit checks the live USB ledger authorization and the complete attempt.
 * proof obtains fresh signed time for the candidate origin. identity checks
 * certificate dates using only that epoch, then verifies the remote device. */
typedef struct {
    void *user;
    uint64_t authorized_ms;
    uint64_t (*now_ms)(void *);
    int (*floor)(void *,int64_t *);
    bool (*permit)(void *,const meeting_service_request *);
    bool (*proof)(void *,const meeting_service_request *,int64_t *);
    bool (*identity)(void *,const meeting_service_request *,int64_t);
} meeting_service_verifier;
int meeting_service_verify_candidate(const meeting_service_verifier *v,
    const meeting_service_request *request,int64_t *candidate_epoch);

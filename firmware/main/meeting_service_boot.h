#pragma once
#include "meeting_wifi_command.h"
#include "meeting_wifi_operation.h"

/* Keep failed IDs across retries. If the history fills, require maintenance
 * instead of silently allowing an old authenticated operation to run again. */
enum { MEETING_FIRST_HISTORY=12 };
typedef struct {
    meeting_switch_request request;
    uint8_t status, acknowledged, count;
    meeting_switch_request failed[MEETING_FIRST_HISTORY];
} meeting_first_log;
typedef struct meeting_service_boot_context {
    void *ctx;
    meeting_wifi_slots_io slots;
    int (*legacy)(void *); /* 1 absent, 0 present, negative on any read error */
    int (*load)(void *,meeting_first_log *);
    bool (*save)(void *,const meeting_first_log *);
    bool (*hash)(void *,const uint8_t *,size_t,uint8_t[32]);
    bool switch_present, blank, ready, pending;
    meeting_first_log log;
    meeting_wifi_slot candidate;
    meeting_wifi_trial trial;
} meeting_service_boot_context;

enum { MEETING_BOOT_OK, MEETING_BOOT_STORAGE, MEETING_BOOT_REJECTED };
/* Serialized coordinator only. On error close/reopen all storage handles. */
int meeting_service_boot_restore(meeting_service_boot_context *);
int meeting_wifi_first_apply(meeting_service_boot_context *,const meeting_wifi_command *);
meeting_wifi_operation_result meeting_wifi_first_start(meeting_service_boot_context *,const meeting_wifi_trial_io *,uint64_t);
meeting_wifi_operation_result meeting_wifi_first_poll(meeting_service_boot_context *,uint64_t,bool);
/* Authenticated commands only. Zero delegates to the existing switch protocol. */
uint8_t meeting_wifi_first_dispatch(meeting_wifi_operation *,const meeting_wifi_command *);
bool meeting_service_boot_nvs_bind(meeting_service_boot_context *,void *,const meeting_wifi_slots_io *,const meeting_wifi_switch *);

enum { MEETING_BOOT_FAULT, MEETING_BOOT_OFFLINE, MEETING_BOOT_WIFI, MEETING_BOOT_LEGACY };
int meeting_service_boot_mode(void);
bool meeting_service_install_verified(void);

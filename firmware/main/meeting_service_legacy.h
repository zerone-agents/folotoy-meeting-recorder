#pragma once
#include "meeting_service_migration.h"

/* Mounted legacy device, coordinator lock held, no in-flight storage
 * changes. These callbacks read only and never create enrollment state. */
int meeting_service_legacy_source(void *u,meeting_migration_source *out);
int meeting_service_legacy_check(void *u,const uint8_t digest[32]);
/* Public receipt fields only. No token, CA PEM, Wi-Fi or recording data. */
typedef struct {
    char origin[201],device_id[101];
    uint8_t ca[32];
} meeting_legacy_public;
int meeting_service_legacy_public(const uint8_t digest[32],meeting_legacy_public *out);

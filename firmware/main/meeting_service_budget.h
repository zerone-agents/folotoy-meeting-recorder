#pragma once
#include <stddef.h>

enum { MEETING_SERVICE_BUDGET_OK = 0, MEETING_SERVICE_NO_SPACE = 1 };

/* Caller holds the storage lock. Exclude GC and unusable entries from free_entries.
 * A successful preflight does not replace commit and readback checks. */
int meeting_service_budget_check(size_t free_entries, size_t required_entries,
                                 size_t reserve_entries);

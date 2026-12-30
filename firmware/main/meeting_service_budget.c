#include "meeting_service_budget.h"

int meeting_service_budget_check(size_t free_entries, size_t required_entries,
                                 size_t reserve_entries)
{
    if (required_entries > free_entries || reserve_entries > free_entries - required_entries)
        return MEETING_SERVICE_NO_SPACE;
    return MEETING_SERVICE_BUDGET_OK;
}

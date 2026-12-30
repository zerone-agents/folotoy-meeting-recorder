#include "meeting_service_budget.h"
#include "meeting_config_fragments.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>

static void test_full_nvs(void)
{
    unsigned active = 1;
    if (meeting_service_budget_check(99, 90, 10) == 0) active = 0;
    assert(active == 1);
    assert(meeting_service_budget_check(100, 90, 10) == 0);
    assert(meeting_service_budget_check(8, 9, 0) != 0);
    assert(meeting_service_budget_check(8, 0, 9) != 0);
    assert(meeting_service_budget_check(SIZE_MAX, SIZE_MAX, 1) != 0);
    assert(meeting_service_budget_check(SIZE_MAX, 1, SIZE_MAX) != 0);
}

static void test_max_frame(void)
{
    uint8_t bytes[6144];
    meeting_config_fragments state;
    assert(meeting_config_fragments_bind(&state, bytes, sizeof bytes));
    assert(meeting_config_fragments_begin(&state, 1, 6144));
    meeting_config_fragments_reset(&state);
    assert(!meeting_config_fragments_begin(&state, 2, 6145));
    assert(!state.active);
}

int main(void)
{
    test_full_nvs();
    test_max_frame();
    puts("service NVS reserve and BLE frame limits: PASS");
}

#pragma once
#ifdef ESP_PLATFORM
#include "sdkconfig.h"
#endif
#if CONFIG_MEETING_SERVICE_MEMORY_PROBE
#include "esp_heap_caps.h"
#include "esp_log.h"
static inline void meeting_service_probe(const char *phase)
{
    const uint32_t caps=MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT;
    ESP_LOGI("service_probe","%s free=%u minimum=%u largest=%u",phase,
        (unsigned)heap_caps_get_free_size(caps),(unsigned)heap_caps_get_minimum_free_size(caps),
        (unsigned)heap_caps_get_largest_free_block(caps));
}
#else
#define meeting_service_probe(phase) ((void)0)
#endif

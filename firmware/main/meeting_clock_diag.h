#pragma once
#ifdef ESP_PLATFORM
#include "esp_log.h"
#define CLOCK_FAIL(stage) ESP_LOGW("clock_diag","failed stage=%s",stage)
#else
#define CLOCK_FAIL(stage) ((void)0)
#endif

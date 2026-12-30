#pragma once
#include "esp_err.h"
#define CONFIG_PARTITION_TABLE_OFFSET 0x8000
esp_err_t esp_flash_read(void *,void *,uint32_t,uint32_t);

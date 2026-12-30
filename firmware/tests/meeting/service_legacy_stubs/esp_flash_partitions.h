#pragma once
#include "esp_err.h"
typedef struct {uint8_t fields[32];} esp_partition_info_t;
esp_err_t esp_partition_table_verify(const esp_partition_info_t *,bool,int *);

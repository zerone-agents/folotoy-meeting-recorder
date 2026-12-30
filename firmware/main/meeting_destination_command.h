#pragma once
#include "meeting_config_ble.h"
#include "meeting_service_context.h"

bool meeting_destination_receive(meeting_config_ble_inbox *box,meeting_pairing_token token,uint8_t *data,size_t n);
bool meeting_destination_ready(const meeting_service_request *request);

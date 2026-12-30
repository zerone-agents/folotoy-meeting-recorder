#pragma once
#include "meeting_service_context.h"
#include "meeting_pairing_session.h"

/* Authenticated Security 2 management worker only. No service transactions
 * or other station operations may run concurrently with this exchange. */
int meeting_service_station_ble(meeting_service_ctx *ctx,meeting_pairing_token token,
    const uint8_t *packet,size_t n,uint8_t *reply,size_t *reply_size);

/* Only from the physically authorized USB maintenance image, with normal
 * application tasks and radios stopped, filesystem mounted and RNG ready. */
bool meeting_service_station_usb(meeting_service_ctx *ctx);

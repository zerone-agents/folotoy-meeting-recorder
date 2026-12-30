#pragma once
#include "meeting_service_txn.h"
#include "meeting_config_ble.h"
#include "meeting_network.h"

void meeting_service_device_context(meeting_service_ctx *);
void meeting_service_display(char *,size_t,char *,size_t);
bool meeting_service_receive(meeting_config_ble_inbox *,meeting_pairing_token,uint8_t *,size_t);
bool meeting_service_run(void);
bool meeting_service_busy(void);
bool meeting_service_cancel(void);
void meeting_service_disconnect(void);
int meeting_service_restore(meeting_config *,meeting_time_anchor *,const meeting_clock_io *);
bool meeting_service_needs_reload(void);
void meeting_service_legacy_loaded(const char *origin);

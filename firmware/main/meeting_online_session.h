#pragma once
#include "meeting_upload_session.h"
/* Only call after snapshot verification while holding the same source lock,
 * from the network worker while it owns Wi-Fi.
 * Disconnect or recording start cancels the current session; no local deletion. */
typedef struct {
 meeting_https_config https;
 bool (*has_ip)(void *ctx);
 void *network_ctx;
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
 uint64_t destination_generation;
#endif
} meeting_online_config;
meeting_upload_result meeting_online_session(FILE *source,const meeting_snapshot *snapshot,
                                              const meeting_recording_time *time,
                                              const meeting_online_config *config, meeting_manifest *confirmed);

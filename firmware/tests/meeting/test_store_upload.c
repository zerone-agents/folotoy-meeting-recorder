#include "meeting_store_upload.h"
#include "sc_store.h"
#include <assert.h>

static int acquired, prepared, sessions, released, timing_reads, timing_ok=1;
static meeting_recording_time persisted_time={.recorded_at_present=true,.recorded_at=1800000000,.time_trust=2,.ended_at_present=true,.ended_at=1800000380};
static int acquire_ok = 1, prepare_ok = 1, release_ok = 1, confirm_ok = 1, confirmations;
static FILE *source;
static meeting_upload_result session_result = MEETING_UPLOAD_CONFIRMED;
static sc_confirmation_status existing=SC_CONFIRMATION_ABSENT;

FILE *sc_store_upload_acquire(uint32_t id) {
    assert(id == 7); acquired++; return acquire_ok ? source : NULL;
}
esp_err_t sc_store_prepare_snapshot(uint32_t id, meeting_snapshot *snapshot, meeting_cancel_fn cancelled, void *ctx) {
    (void)cancelled; (void)ctx;
    assert(id == 7 && snapshot); prepared++; return prepare_ok ? ESP_OK : 1;
}
bool sc_store_record_timing(uint32_t id,const meeting_snapshot *snapshot,meeting_recording_time *out) {
    assert(id==7&&snapshot&&out&&acquired&&prepared>0);timing_reads++;*out=persisted_time;return timing_ok;
}
esp_err_t sc_store_upload_release(FILE *file) {
    assert(file == source); released++; return release_ok ? ESP_OK : 1;
}
meeting_upload_result meeting_online_session(FILE *file, const meeting_snapshot *snapshot,
    const meeting_recording_time *time, const meeting_online_config *config, meeting_manifest *confirmed) {
    assert(confirmed);
    assert(file == source && snapshot && config && time && time->ended_at_present && time->ended_at==persisted_time.ended_at);
    sessions++; return session_result;
}
esp_err_t sc_store_confirm_upload(FILE *file, const meeting_snapshot *snapshot, const meeting_manifest *manifest) {
    assert(file == source && snapshot && manifest); confirmations++; return confirm_ok ? ESP_OK : 1;
}
sc_confirmation_status sc_store_check_confirmation(FILE *file,const meeting_snapshot *snapshot,
                                                    const meeting_recording_time *time,
                                                    meeting_cancel_fn cancelled,void *ctx) {
    (void)cancelled; (void)ctx;
    assert(file==source && snapshot && time && time->ended_at_present && time->ended_at==persisted_time.ended_at);return existing;
}
int main(void) {
    source = tmpfile(); assert(source);
    meeting_online_config config = {0};
    assert(meeting_store_upload(7, NULL) == MEETING_UPLOAD_FAILED);
    acquire_ok = 0;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    assert(acquired == 1 && prepared == 0 && released == 0);
    acquire_ok = 1; prepare_ok = 0;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    assert(prepared == 1 && sessions == 0 && released == 1);
    prepare_ok = 1; session_result = MEETING_UPLOAD_PAUSED;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_PAUSED);
    assert(sessions == 1 && released == 2);
    session_result = MEETING_UPLOAD_CONFIRMED; release_ok = 0;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    assert(sessions == 2 && released == 3);
    release_ok = 1; confirm_ok = 0;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    confirm_ok = 1;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_CONFIRMED);
    assert(sessions == 4 && released == 5 && confirmations == 3);
    existing=SC_CONFIRMATION_PRESENT;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_CONFIRMED);
    assert(sessions == 4 && released == 6 && confirmations == 3);
    existing=SC_CONFIRMATION_ERROR;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    assert(sessions == 4 && released == 7 && confirmations == 3);
    existing=SC_CONFIRMATION_ABSENT;session_result=MEETING_UPLOAD_FAILED;
    assert(meeting_store_upload(7, &config) == MEETING_UPLOAD_FAILED);
    assert(sessions == 5 && released == 8 && confirmations == 3);
    timing_ok=0;int old_sessions=sessions,old_confirm=confirmations;
    assert(meeting_store_upload(7,&config)==MEETING_UPLOAD_FAILED&&sessions==old_sessions&&confirmations==old_confirm);
    assert(timing_reads>0);
    fclose(source);
    return 0;
}

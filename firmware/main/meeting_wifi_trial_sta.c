#include "meeting_wifi_trial_sta.h"
#include "meeting_sta.h"
#include "sdkconfig.h"
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
#include "esp_wifi.h"
#include <string.h>
#endif
static bool start(void *ctx,const char *ssid,const char *password){
 meeting_wifi_trial_sta *owner=ctx;if(!owner||owner->owned||meeting_sta_running())return false;
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
 if(!ssid||strlen(ssid)>32)return false;
 memcpy(owner->expected_ssid,ssid,strlen(ssid)+1);
#endif
 owner->owned=true;return meeting_sta_start(ssid,password)==ESP_OK;
}
static bool stop(void *ctx){
 meeting_wifi_trial_sta *owner=ctx;if(!owner)return false;if(!owner->owned)return !meeting_sta_running();
 if(meeting_sta_stop()!=ESP_OK)return false;
 owner->owned=false;return true;
}
static bool ip(void *ctx){
 meeting_wifi_trial_sta *owner=ctx;
 if(!owner||!owner->owned||!meeting_sta_has_ip())return false;
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
 wifi_ap_record_t ap={0};
 return esp_wifi_sta_get_ap_info(&ap)==ESP_OK&&!strncmp(owner->expected_ssid,(const char *)ap.ssid,33);
#else
 return true;
#endif
}
bool meeting_wifi_trial_sta_bind(meeting_wifi_trial_sta *owner,meeting_wifi_trial_io *out){
 if(!owner||!out||owner->owned)return false;
 *out=(meeting_wifi_trial_io){owner,start,stop,ip};return true;
}

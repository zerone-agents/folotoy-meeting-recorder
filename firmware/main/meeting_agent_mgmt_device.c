#include "meeting_agent_mgmt.h"
#include "meeting_commission.h"
#include "meeting_management_credential_nvs.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "nvs.h"
#include "sdkconfig.h"
#include <string.h>

#if CONFIG_MEETING_AGENT_MGMT_PROVISION && CONFIG_MEETING_SERVICE_EXPERIMENTAL
#include "meeting_service_boot.h"
#include "meeting_service_device.h"
#include "meeting_service_floor.h"
#include "meeting_service_slots.h"
#include "meeting_service_station.h"
#include "bootloader_random.h"
#include "driver/usb_serial_jtag.h"
#include "esp_littlefs.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include <stdio.h>

static bool absent(const char *name,const char *key)
{
    nvs_handle_t h;
    esp_err_t err=nvs_open(name,NVS_READONLY,&h);
    if(err==ESP_ERR_NVS_NOT_FOUND)return true;
    if(err!=ESP_OK)return false;
    size_t n=0;
    err=nvs_get_blob(h,key,NULL,&n);
    nvs_close(h);
    return err==ESP_ERR_NVS_NOT_FOUND;
}
static bool rotate_legacy(void)
{
    esp_vfs_littlefs_conf_t conf={.base_path="/lfs",.partition_label="storage",.format_if_mount_failed=false};
    usb_serial_jtag_driver_config_t cfg={.tx_buffer_size=512,.rx_buffer_size=512};
    if(esp_vfs_littlefs_register(&conf)!=ESP_OK||!meeting_service_install_verified()||
       usb_serial_jtag_driver_install(&cfg)!=ESP_OK)return false;
    meeting_service_ctx context={0};
    meeting_service_device_context(&context);
    bootloader_random_enable();
    bool ok=meeting_service_station_usb(&context);
    bootloader_random_disable();
    return ok;
}
static bool exchange(const char *topic,const char *identity,uint8_t *data,size_t n)
{
    char message[112];
    int len=snprintf(message,sizeof(message),"MMP1 %s %s\n",topic,identity);
    if(len<=0||len>=(int)sizeof(message)||
       usb_serial_jtag_write_bytes(message,len,pdMS_TO_TICKS(1000))!=len)return false;
    int64_t until=esp_timer_get_time()+60000000;
    size_t used=0;
    while(used<n&&esp_timer_get_time()<until){
        if(!usb_serial_jtag_is_connected())return false;
        int got=usb_serial_jtag_read_bytes(data+used,n-used,pdMS_TO_TICKS(100));
        if(got<0)return false;
        used+=(size_t)got;
    }
    return used==n;
}
static bool enroll(const meeting_mgmt_io *io,const uint8_t management[16])
{
    esp_vfs_littlefs_conf_t conf={.base_path="/lfs",.partition_label="storage",.format_if_mount_failed=false};
    if(esp_vfs_littlefs_register(&conf)!=ESP_OK||!meeting_service_install_verified()||
       !absent("meeting_config","active")||!absent("meeting_clock","floor")||
       !absent("service","prepare")||!absent("service","slot0")||!absent("service","slot1")||
       !absent("service","migration"))return false;
    uint8_t installation[16],nonce[16],packet[81]={0};
    FILE *file=fopen("/lfs/install.id","rb");
    if(!file)return false;
    size_t n=fread(installation,1,16,file);
    if(fclose(file)||n!=16)return false;
    usb_serial_jtag_driver_config_t cfg={.tx_buffer_size=512,.rx_buffer_size=512};
    if(usb_serial_jtag_driver_install(&cfg)!=ESP_OK)return false;
    bootloader_random_enable();
    esp_fill_random(nonce,16);
    bootloader_random_disable();
    char identity[66];
    for(unsigned i=0;i<16;i++){
        snprintf(identity+2*i,3,"%02x",installation[i]);
        snprintf(identity+33+2*i,3,"%02x",nonce[i]);
    }
    identity[32]=' ';
    bool ok=exchange("KEY",identity,packet,80)&&!memcmp(packet,nonce,16)&&
            meeting_agent_mgmt_install(io,management,(char *)packet+16,true)==MEETING_MGMT_OK;
    volatile uint8_t *wipe=packet;
    for(size_t i=0;i<sizeof(packet);i++)wipe[i]=0;
    if(!ok||!exchange("PERMIT",identity,packet,32)||memcmp(packet,nonce,16))return false;
    meeting_service_ctx context={0};
    meeting_service_device_context(&context);
    service_pointer pointer;
    int read=service_read_pointer(&context,&pointer);
    if(read==1){
        if(!meeting_service_floor_provision(installation,management,1,packet+16)||
           meeting_service_initialize(&context,installation,management,1,NULL,0))return false;
    }else if(read||pointer.state!=SERVICE_BLANK||pointer.generation||pointer.floor||pointer.last.sequence||
             pointer.last.management_generation!=1||memcmp(pointer.last.installation_id,installation,16)||
             memcmp(pointer.last.management_id,management,16)||absent("meeting_clock","initial")||
             !meeting_service_floor_provision(installation,management,1,packet+16))return false;
    return exchange("DONE",identity,packet,16)&&!memcmp(packet,nonce,16);
}
#endif
#if CONFIG_MEETING_AGENT_MGMT_PROVISION
bool meeting_agent_mgmt_provision_device(void)
{
    if(!meeting_commission_allowed()){ESP_LOGE("meeting_mgmt","Target not authorized");return false;}
    uint8_t mac[6],id[16];
    if(esp_efuse_mac_get_default(mac)!=ESP_OK||!meeting_agent_mgmt_device_id(mac,id)){
        ESP_LOGE("meeting_mgmt","Device identity unavailable");return false;
    }
    nvs_handle_t handle;
    esp_err_t err=nvs_open("meeting_mgmt",NVS_READWRITE,&handle);
    if(err!=ESP_OK){ESP_LOGE("meeting_mgmt","Identity namespace open failed: %s",esp_err_to_name(err));return false;}
    meeting_mgmt_io io;
    bool bound=meeting_mgmt_nvs_bind(&handle,&io);
    meeting_mgmt_result result=MEETING_MGMT_ERROR;
    if(bound){
        const char *action=CONFIG_MEETING_AGENT_MGMT_ACTION;
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
        if(!strcmp(action,"legacy-rotate")&&!CONFIG_MEETING_AGENT_MGMT_SECRET[0])
            result=rotate_legacy()?MEETING_MGMT_OK:MEETING_MGMT_ERROR;
        else if(!strcmp(action,"install")&&!CONFIG_MEETING_AGENT_MGMT_SECRET[0])
            result=enroll(&io,id)?MEETING_MGMT_OK:MEETING_MGMT_ERROR;
        else if(!absent("service","active")||!absent("service","prepare")||
                !absent("service","slot0")||!absent("service","slot1")||
                !absent("service","migration")||!absent("meeting_clock","initial"))
            result=MEETING_MGMT_CONFLICT;
        else
#endif
        if(!strcmp(action,"install"))
            result=meeting_agent_mgmt_install(&io,id,CONFIG_MEETING_AGENT_MGMT_SECRET,true);
        else if(!strcmp(action,"rotate")||!strcmp(action,"revoke"))
            result=meeting_agent_mgmt_maintain(&io,id,CONFIG_MEETING_AGENT_MGMT_SECRET,
                CONFIG_MEETING_AGENT_MGMT_EXPECTED_GENERATION,!strcmp(action,"revoke"),true);
    }
    bool ok=result==MEETING_MGMT_OK;
    if(!ok)ESP_LOGE("meeting_mgmt","Identity installation failed: result=%d",(int)result);
    nvs_close(handle);
    if(ok)ESP_LOGI("meeting_mgmt","Management credential committed; restore normal application");
    return ok;
}
#endif

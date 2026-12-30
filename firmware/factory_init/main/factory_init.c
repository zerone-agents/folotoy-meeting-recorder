/* Isolated USB preparation image. Never linked to the recorder. */
#include "bootloader_random.h"
#include "bsp_button.h"
#include "bsp_display.h"
#include "driver/usb_serial_jtag.h"
#include "esp_flash.h"
#include "esp_littlefs.h"
#include "esp_mac.h"
#include "esp_partition.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lvgl.h"
#include "mbedtls/sha256.h"
#include "nvs_flash.h"
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static atomic_int decision;
static lv_obj_t *label;
static uint8_t page[4096];
static void key(bsp_btn_t btn,bsp_btn_ev_t event,void *arg)
{
    (void)arg;
    int waiting=0;
    if(event==BSP_BTN_CLICK)atomic_compare_exchange_strong(&decision,&waiting,btn==BSP_BTN_OK?1:-1);
}
static bool display(const char *message)
{
    if(!bsp_lvgl_lock(1000))return false;
    if(!label)label=lv_label_create(lv_screen_active());
    lv_label_set_text(label,message);
    lv_obj_center(label);
    bsp_lvgl_unlock();
    bsp_display_backlight(100);
    return true;
}
static bool erased(const esp_partition_t *p)
{
    if(!p||p->address!=0x310000||p->size!=0x4f0000||p->encrypted)return false;
    for(size_t off=0;off<p->size;off+=sizeof(page)){
        if(esp_partition_read(p,off,page,sizeof(page))!=ESP_OK)return false;
        for(size_t i=0;i<sizeof(page);i++)if(page[i]!=0xff)return false;
        if(!(off%65536))vTaskDelay(1);
    }
    return true;
}
static void hex(char *out,const uint8_t *p,size_t n)
{
    for(size_t i=0;i<n;i++)snprintf(out+2*i,3,"%02x",p[i]);
}
static bool request(const char *topic,const char *identity,uint32_t timeout)
{
    char message[160],reply[160];
    int n=snprintf(message,sizeof(message),"MFI1 %s %s\n",topic,identity);
    if(n<=0||n>=(int)sizeof(message)||usb_serial_jtag_write_bytes(message,n,pdMS_TO_TICKS(500))!=n)return false;
    int64_t until=esp_timer_get_time()+1000LL*timeout;
    int used=0;
    while(esp_timer_get_time()<until&&used<n){
        if(!usb_serial_jtag_is_connected())return false;
        int got=usb_serial_jtag_read_bytes(reply+used,n-used,pdMS_TO_TICKS(30));
        if(got<0)return false;
        used+=got;
    }
    return used==n&&!memcmp(message,reply,n);
}
static bool write_checked(const char *path,const uint8_t id[16])
{
    FILE *f=fopen(path,"wb");
    if(!f)return false;
    bool ok=fwrite(id,1,16,f)==16;
    if(fclose(f)||!ok)return false;
    f=fopen(path,"rb");
    if(!f)return false;
    uint8_t check[17];
    ok=fread(check,1,sizeof(check),f)==16&&feof(f)&&!memcmp(check,id,16);
    return !fclose(f)&&ok;
}
static bool record(nvs_handle_t h,uint8_t status,const uint8_t id[16])
{
    uint8_t data[17]={status},check[17];
    memcpy(data+1,id,16);
    size_t n=sizeof(check);
    return nvs_set_blob(h,"record",data,sizeof(data))==ESP_OK&&nvs_commit(h)==ESP_OK&&
           nvs_get_blob(h,"record",check,&n)==ESP_OK&&n==sizeof(data)&&!memcmp(data,check,n);
}
static bool prepare(void)
{
    const esp_partition_t *storage=esp_partition_find_first(ESP_PARTITION_TYPE_DATA,ESP_PARTITION_SUBTYPE_ANY,"storage");
    uint8_t mac[6],digest[32],nonce[16],id[16];
    if(esp_efuse_mac_get_default(mac)!=ESP_OK||
       esp_flash_read(NULL,page,CONFIG_PARTITION_TABLE_OFFSET,3072)!=ESP_OK||
       mbedtls_sha256(page,3072,digest,0)!=0||!erased(storage))return false;
    nvs_handle_t h;
    if(nvs_flash_init()!=ESP_OK||nvs_open("meeting_init",NVS_READWRITE,&h)!=ESP_OK)return false;
    uint8_t previous[17];size_t n=sizeof(previous);
    esp_err_t err=nvs_get_blob(h,"record",previous,&n);
    if(err!=ESP_ERR_NVS_NOT_FOUND&&(err!=ESP_OK||n!=sizeof(previous)||previous[0]!=1))return false;
    bootloader_random_enable();
    esp_fill_random(nonce,sizeof(nonce));
    esp_fill_random(id,sizeof(id));
    bootloader_random_disable();
    char identity[144];
    hex(identity,mac,6);identity[12]=' ';
    hex(identity+13,digest,32);identity[77]=' ';
    hex(identity+78,nonce,16);identity[110]=' ';
    hex(identity+111,id,16);
    if(!request("BEGIN",identity,30000)||!display("Initialize recordings?\nOK to confirm\nUP or DOWN to cancel")||
       bsp_button_init(key,NULL)!=ESP_OK)return false;
    int64_t until=esp_timer_get_time()+60000000;
    unsigned seq=0;
    while(atomic_load(&decision)==0&&esp_timer_get_time()<until){
        char topic[12];
        snprintf(topic,sizeof(topic),"P%u",seq++);
        if(!request(topic,identity,1000))return false;
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    if(atomic_load(&decision)!=1||esp_timer_get_time()>=until||!erased(storage)||
       !request("OK",identity,1000)||!record(h,1,id)||!request("COMMIT",identity,1000)||
       !usb_serial_jtag_is_connected())return false;
    esp_vfs_littlefs_conf_t conf={.base_path="/lfs",.partition_label="storage",.format_if_mount_failed=false};
    if(esp_littlefs_format("storage")!=ESP_OK||esp_vfs_littlefs_register(&conf)!=ESP_OK||
       mkdir("/lfs/rec",0775)||!write_checked("/lfs/rec/.test",nonce)||unlink("/lfs/rec/.test")||
       !write_checked("/lfs/install.id",id)||esp_vfs_littlefs_unregister("storage")!=ESP_OK||
       !record(h,2,id))return false;
    nvs_close(h);
    return request("DONE",identity,3000);
}
void app_main(void)
{
    usb_serial_jtag_driver_config_t cfg={.tx_buffer_size=512,.rx_buffer_size=512};
    if(bsp_display_init()!=ESP_OK||!bsp_lvgl_init()||usb_serial_jtag_driver_install(&cfg)!=ESP_OK)return;
    if(!display("USB preparation\nChecking storage"))return;
    display(prepare()?"Verified. Restore app.":"Stopped. Check on PC.");
}

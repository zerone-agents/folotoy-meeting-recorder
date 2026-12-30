/* Meeting recorder interface. All LVGL work is in the LVGL timer task. */
#include "bsp_locale.h"
#include "sc_ui.h"
#include "sc_ui_text.h"
#include "sc_audio.h"
#include "sc_core.h"
#include "sc_proto.h"
#include "sc_store.h"
#include "lvgl.h"
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
#include "meeting_service_device.h"
static lv_obj_t *config_service_row,*config_service_host;
#endif
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
LV_FONT_DECLARE(meeting_font_16);

#define BG 0x111720
#define INK 0xF4F2EA
#define MUTED 0xAAB6BD
#define BLUE 0x6AC5D8
#define ALERT 0xFF866B
#define RING_TRACK 0x546B78
#define RING_DIAMETER 152
#define RING_WIDTH 10
#define ROWS 6
#define NAME_X BSP_LANG(116, 144)
static atomic_int page_request;
static atomic_int selected_index=ATOMIC_VAR_INIT(-1);
static atomic_uint displayed_selection_id;
static atomic_bool keep_awake;
static lv_obj_t *export_name,*export_key;
static lv_obj_t *title,*body,*config_wifi_row,*config_wifi_name,*config_ble_row,*config_ble_name,*footer,*network_icon,*wifi_slash,*battery_fill,*battery_unknown;
static lv_obj_t *recording_panel, *recording_ring, *recording_clock, *recording_state;
static uint8_t displayed_record_status = UINT8_MAX;
static uint32_t displayed_record_seconds = UINT32_MAX;
/* Recording metadata is immutable after creation; avoid reading NVS every
 * 200 ms from the display task. File IDs are never reused. */
typedef struct { uint32_t id; int64_t epoch; bool known; } display_time;
static display_time display_times[ROWS];
static size_t display_start=(size_t)-1;
static const char *upload_detail_text(meeting_network_state state)
{
    switch(state){
    case MEETING_NETWORK_CLOCK_REQUIRED:return BSP_LANG("等待同步时间", "Waiting for clock");
    case MEETING_NETWORK_SYNCING:return BSP_LANG("正在上传", "Uploading...");
    case MEETING_NETWORK_RETRY:return BSP_LANG("等待重新上传", "Upload pending");
    case MEETING_NETWORK_UPGRADE_REQUIRED:return BSP_LANG("服务需升级", "Update server");
    case MEETING_NETWORK_STOPPING:return BSP_LANG("正在停止上传", "Stopping upload");
    default:return "";
    }
}

static lv_obj_t *make_text(lv_obj_t *parent,const lv_font_t *font,int x,int y,int width,uint32_t color)
{
    lv_obj_t *obj=lv_label_create(parent);
    lv_obj_set_pos(obj,x,y);lv_obj_set_width(obj,width);
    lv_obj_set_style_text_font(obj,font,0);
    lv_obj_set_style_text_color(obj,lv_color_hex(color),0);
    lv_obj_set_style_text_line_space(obj,5,0);
    lv_label_set_text(obj,"");
    return obj;
}

static void refresh_recording_level(lv_timer_t *timer)
{
    (void)timer;
    if (displayed_record_status != SC_REC_RECORDING ||
        lv_obj_has_flag(recording_panel, LV_OBJ_FLAG_HIDDEN)) return;

    lv_arc_set_value(recording_ring, sc_audio_level());
}

static void refresh_recording_panel(const sc_snapshot_t *snapshot)
{
    if (displayed_record_status != snapshot->rec_status) {
        displayed_record_status = snapshot->rec_status;
        bool recording = displayed_record_status == SC_REC_RECORDING;
        bool paused = displayed_record_status == SC_REC_PAUSED;
        lv_label_set_text(recording_state, recording ? BSP_LANG("录音中", "Recording") : paused ? BSP_LANG("已暂停", "Paused") : BSP_LANG("准备录音", "Ready"));
        lv_obj_set_style_text_color(recording_state, lv_color_hex(paused ? ALERT : MUTED), 0);
        lv_arc_set_value(recording_ring, recording ? sc_audio_level() : 0);
    }
    if (displayed_record_seconds != snapshot->rec_seconds) {
        displayed_record_seconds = snapshot->rec_seconds;
        lv_label_set_text_fmt(recording_clock, "%02lu:%02lu", (unsigned long)(displayed_record_seconds / 60),
                              (unsigned long)(displayed_record_seconds % 60));
    }
}

static void refresh(lv_timer_t *timer)
{
    (void)timer;sc_snapshot_t s;sc_core_snapshot(&s);
    bool setup=s.setup.state!=MEETING_SETUP_IDLE;
    bool wifi=s.link>=SC_LINK_WIFI_PENDING;
    atomic_store(&keep_awake,setup||wifi);
    bool wifi_connecting=!s.wifi_has_ip&&s.connected_ssid[0];
    bool show_slash=!s.config_ble_active&&!s.wifi_has_ip&&!wifi_connecting;
    lv_label_set_text(network_icon,s.config_ble_active?LV_SYMBOL_BLUETOOTH:LV_SYMBOL_WIFI);
    bool blink=s.config_ble_active?!s.config_ble_authenticated:wifi_connecting;
    lv_obj_set_style_opa(network_icon,
        blink&&(lv_tick_get()/500)%2?LV_OPA_TRANSP:LV_OPA_COVER,0);
    if(show_slash)lv_obj_remove_flag(wifi_slash,LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(wifi_slash,LV_OBJ_FLAG_HIDDEN);
    if(s.battery_soc>=0&&s.battery_soc<=100){
        lv_obj_add_flag(battery_unknown,LV_OBJ_FLAG_HIDDEN);
        if(s.battery_soc==0)lv_obj_add_flag(battery_fill,LV_OBJ_FLAG_HIDDEN);
        else {lv_obj_set_width(battery_fill,(s.battery_soc*18+99)/100);lv_obj_remove_flag(battery_fill,LV_OBJ_FLAG_HIDDEN);}
    }else{
        lv_obj_add_flag(battery_fill,LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(battery_unknown,LV_OBJ_FLAG_HIDDEN);
    }
    int page=atomic_load(&page_request);
    bool delete_visible = s.delete_review_busy || s.delete_review.stage != MEETING_DELETE_UI_IDLE;
    bool normal_page = !setup && !wifi && s.storage_ready && !delete_visible;
    if (normal_page && page == 0) lv_obj_remove_flag(recording_panel, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(recording_panel, LV_OBJ_FLAG_HIDDEN);
    if(page!=2||!normal_page){
        lv_obj_add_flag(config_wifi_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(config_wifi_name,LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(config_ble_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(config_ble_name,LV_OBJ_FLAG_HIDDEN);
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
        lv_obj_add_flag(config_service_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(config_service_host,LV_OBJ_FLAG_HIDDEN);
#endif
        lv_obj_set_y(body, normal_page && page == 0 ? BSP_LANG(237, 233) : 95);
    }
    if(BSP_ENGLISH && (!wifi || setup || !s.storage_ready || delete_visible)){
        lv_obj_add_flag(export_name,LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(export_key,LV_OBJ_FLAG_HIDDEN);
    }
    if(setup){
        if(s.setup.state==MEETING_SETUP_PAIRING){
            lv_label_set_text(title,BSP_LANG("安全连接", "Pair device"));
            lv_label_set_text_fmt(body,BSP_LANG("在电脑上输入配对码:\n\n%s\n\n等待配置...", "Enter code on computer:\n\n%s\n\nWaiting for setup..."),s.setup.code);
            lv_label_set_text(footer,BSP_LANG("长按 OK 取消", "Hold OK to cancel"));
        }else if(s.setup.state==MEETING_SETUP_REVIEW){
            char hash[65];
            for(unsigned i=0;i<32;i++)snprintf(hash+2*i,3,"%02X",s.setup.ca_sha256[i]);
            lv_label_set_text(title,BSP_LANG("确认配置", "Verify setup"));
            lv_label_set_text_fmt(body,"CA SHA-256:\n%.16s\n%.16s\n%.16s\n%.16s\n\nUTC: %lld",
                                  hash,hash+16,hash+32,hash+48,(long long)s.setup.utc);
            lv_label_set_text(footer,BSP_LANG("OK 确认 | 长按取消", "OK confirm | Hold cancel"));
        }else if(s.setup.state==MEETING_SETUP_FIRST_CLOCK){
            lv_label_set_text(title,BSP_LANG("首次设置时间", "Set clock"));
            lv_label_set_text_fmt(body,BSP_LANG("没有保存时间下限。\n请核对电脑时间。\n\nUTC: %lld\n\n手动配置", "Clock not set.\nCheck computer time.\n\nUTC: %lld\n\nManual setup"),
                                  (long long)s.setup.utc);
            lv_label_set_text(footer,BSP_LANG("OK 确认 | 长按取消", "OK confirm | Hold cancel"));
        }else{
            lv_label_set_text(title,BSP_LANG("配置已保存", "Setup saved"));
            lv_label_set_text(body,BSP_LANG("等待电脑确认。", "Waiting for computer."));
            lv_label_set_text(footer,BSP_LANG("长按 OK 取消", "Hold OK to cancel"));
        }
        return;
    }
    if(!s.storage_ready){
        lv_label_set_text(title,BSP_LANG("存储不可用", "Storage unavailable"));
        lv_label_set_text(body,BSP_LANG("可能有录音。\n\n请使用恢复工具。\n不要格式化存储。", "Recordings may remain.\n\nUse the recovery tool.\nDo not format."));
        lv_label_set_text(footer,BSP_LANG("无法录音", "Recording disabled"));return;
    }
    if(delete_visible){
        lv_label_set_text(title,s.delete_review.stage==MEETING_DELETE_UI_CONFIRM?BSP_LANG("确认删除", "Confirm deletion"):BSP_LANG("删除录音", "Delete recording"));
        if(s.delete_commit_busy)lv_label_set_text(body,BSP_LANG("正在准备删除...\n\n请稍候。", "Preparing to delete...\n\nPlease wait."));
        else if(s.delete_review_busy)lv_label_set_text(body,BSP_LANG("正在检查录音...\n\n长按 OK 取消。", "Checking recording...\n\nHold OK to cancel."));
        else if(s.delete_review.visibility==MEETING_DELETE_CONFIRMED)
            lv_label_set_text(body,BSP_LANG("服务器已确认。\n删除设备录音后\n服务器记录会保留。", "Upload confirmed.\nOnly the local copy\nwill be deleted."));
        else if(s.delete_review.visibility==MEETING_DELETE_UNCONFIRMED)
            lv_label_set_text(body,BSP_LANG("尚未收到确认。\n服务器可能有数据。\n设备将停止上传。", "Upload not confirmed.\nServer may have a copy.\nUploads will stop."));
        else lv_label_set_text(body,BSP_LANG("服务器状态未知。\n将删除设备录音。\n服务器数据可能保留。", "Server status unknown.\nLocal copy will be lost.\nServer copy may remain."));
        lv_label_set_text(footer,s.delete_commit_busy?BSP_LANG("请稍候", "Please wait"):s.delete_review_busy?BSP_LANG("长按 OK 取消", "Hold OK to cancel"):
                          s.delete_review.stage==MEETING_DELETE_UI_CONFIRM?BSP_LANG("OK 删除 | 长按取消", "OK delete | Hold cancel"):BSP_LANG("OK 继续 | 长按取消", "OK next | Hold cancel"));return;
    }
    if(wifi){
        lv_label_set_text(title,BSP_LANG("导出文件", "Export files"));
#if BSP_ENGLISH
        lv_label_set_text_fmt(body,"Network:\n\nPassword:\n\nFiles: %lu",(unsigned long)s.wifi_files);
        const char *key=s.password[0]?s.password:"None";
        if(strcmp(lv_label_get_text(export_name),s.ssid))lv_label_set_text(export_name,s.ssid);
        if(strcmp(lv_label_get_text(export_key),key))lv_label_set_text(export_key,key);
        lv_obj_remove_flag(export_name,LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(export_key,LV_OBJ_FLAG_HIDDEN);
#else
        lv_label_set_text_fmt(body,"网络:\n%s\n\n密码:\n%s\n\n文件数: %lu",s.ssid,
                              s.password[0]?s.password:"无密码",(unsigned long)s.wifi_files);
#endif
        lv_label_set_text(footer,BSP_LANG("长按 OK 停止", "Hold OK to stop"));return;
    }
    if(page==0){
        lv_label_set_text(title,BSP_LANG("会议录音", "Meeting Recorder"));
        refresh_recording_panel(&s);
        const char *detail=upload_detail_text(s.network);
        lv_label_set_text_fmt(body,BSP_LANG("录音 %lu 条 | 剩余 %lu KB%s%s", "%lu files | %lu KB free%s%s"),
            (unsigned long)s.file_count,(unsigned long)s.free_kb,detail[0]?"\n":"",detail);
        lv_label_set_text(footer,s.toast[0]?sc_ui_toast_text(s.toast):
                          s.rec_status==SC_REC_RECORDING?BSP_LANG("OK 暂停 | 长按保存", "OK pause | Hold to save"):
                          s.rec_status==SC_REC_PAUSED?BSP_LANG("OK 继续 | 长按保存", "OK resume | Hold save"):
                          s.continuation_upload?BSP_LANG("上传后续录 | 长按取消", "Auto-next | Hold cancel"):BSP_LANG("OK 录音 | 长按保存", "Press OK to record"));
    }else if(page==1){
        static sc_file_entry_t files[ROWS];char text[256];size_t pos=0;
        int selected=atomic_load(&selected_index);size_t start=selected<0?0:(size_t)selected/ROWS*ROWS;
        size_t count=sc_core_files_range(start,files,ROWS);
        uint32_t displayed=0;
        lv_label_set_text(title,s.timezone_known?BSP_LANG("录音列表", "Recordings"):BSP_LANG("录音列表 UTC", "Recordings (UTC)"));
        if(display_start!=start){memset(display_times,0,sizeof(display_times));display_start=start;}
        if(!count)snprintf(text,sizeof(text),BSP_LANG("暂无录音。", "No recordings yet."));
        else for(size_t i=0;i<count&&pos<sizeof(text);i++){
            if(selected>=0&&(size_t)selected==start+i)displayed=files[i].file_id;
            uint32_t sec=files[i].size/SC_UNIT_DATA/50u;
            display_time *stamp=&display_times[i];
            if(stamp->id!=files[i].file_id){
                bool present=false;int64_t epoch=0;uint8_t trust=0;
                stamp->id=files[i].file_id;
                stamp->known=sc_store_record_time(stamp->id,&present,&epoch,&trust)&&present&&trust==2;
                stamp->epoch=epoch;
            }
            char date[24];time_t seconds=(time_t)(stamp->epoch+(s.timezone_known?(int64_t)s.timezone_minutes*60:0));
            struct tm date_tm;
            if(!(stamp->known&&gmtime_r(&seconds,&date_tm)&&
                 strftime(date,sizeof(date),"%y-%m-%d %H:%M",&date_tm)))
                snprintf(date,sizeof(date),BSP_LANG("#%lu 时间未知", "#%lu N/A"),(unsigned long)files[i].file_id);
            int n=snprintf(text+pos,sizeof(text)-pos,"%s%s %lu:%02lu\n",
                selected>=0&&(size_t)selected==start+i?"> ":"  ",date,
                (unsigned long)(sec/60),(unsigned long)(sec%60));
            if(n<0||(size_t)n>=sizeof(text)-pos)break;
            pos+=(size_t)n;
        }
        lv_label_set_text(body,text);atomic_store(&displayed_selection_id,displayed);
        lv_label_set_text(footer,s.toast[0]?sc_ui_toast_text(s.toast):(selected<0?BSP_LANG("OK 选择 | 上下翻页", "OK select | Up/down"):BSP_LANG("上下选择 | 长按删除", "Up/down | Hold delete")));
    }else{
        lv_label_set_text(title,BSP_LANG("配置", "Settings"));
        char zone[24]="";
        if(s.timezone_known){int minutes=s.timezone_minutes;char sign=minutes<0?'-':'+';if(minutes<0)minutes=-minutes;
            snprintf(zone,sizeof(zone)," (UTC%c%02d:%02d)",sign,minutes/60,minutes%60);}
        const char *wifi_state=s.wifi_has_ip?BSP_LANG("已连接", "Online"):wifi_connecting?BSP_LANG("连接中", "Joining"):
                               s.wifi_ap_missing?BSP_LANG("未找到", "Missing"):BSP_LANG("未连接", "Offline");
        const char *ble_state=!s.config_ble_active?BSP_LANG("未启用", "Off"):s.config_ble_authenticated?BSP_LANG("已连接", "Linked"):
                              s.config_ble_connected?BSP_LANG("连接中", "Linking"):BSP_LANG("等待连接", "Waiting");
        char *ssid=s.connected_ssid[0]?s.connected_ssid:s.target_ssid;
        for(char *c=ssid;*c;c++){
            if((unsigned char)*c<32||*c==127)*c=' ';
        }
        lv_label_set_text_fmt(config_wifi_row,"Wi-Fi: %s",wifi_state);
        /* Replacing the label text on every refresh restarts its scroll. */
        if(strcmp(lv_label_get_text(config_wifi_name),ssid))
            lv_label_set_text(config_wifi_name,ssid);
        lv_obj_remove_flag(config_wifi_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(config_wifi_name,LV_OBJ_FLAG_HIDDEN);
        lv_label_set_text_fmt(config_ble_row,BSP_LANG("蓝牙: %s", "BT: %s"),ble_state);
        if(strcmp(lv_label_get_text(config_ble_name),s.config_peer_name))
            lv_label_set_text(config_ble_name,s.config_peer_name);
        lv_obj_remove_flag(config_ble_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(config_ble_name,LV_OBJ_FLAG_HIDDEN);
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
        char state[32]={0},host[201]={0};
        meeting_service_display(state,sizeof(state),host,sizeof(host));
        /* Display only a hostname. Never show URLs, paths, ports or userinfo. */
        char *port=strchr(host,':');
        if(port&&port[1]&&strspn(port+1,"0123456789")==strlen(port+1))*port=0;
        if(strspn(host,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-")!=strlen(host))
            host[0]=0;
        lv_label_set_text_fmt(config_service_row,BSP_LANG("会议服务 %s", "Service: %s"),state);
        if(strcmp(lv_label_get_text(config_service_host),host))
            lv_label_set_text(config_service_host,host);
        lv_obj_remove_flag(config_service_row,LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(config_service_host,LV_OBJ_FLAG_HIDDEN);
        lv_obj_set_y(body,85+4*(meeting_font_16.line_height+3));
        char detail[48];
        if(s.retained_count)
            snprintf(detail,sizeof detail,BSP_LANG("保留 %lu 条 %lu KB","Kept: %lu / %lu KB"),
                     (unsigned long)s.retained_count,(unsigned long)s.retained_kb);
        else snprintf(detail,sizeof detail,"%s",BSP_LANG("设备编号","Device ID"));
        const char *clock=s.time_synced?BSP_LANG("已同步","Synced"):
                          s.time_checking?BSP_LANG("检查中","Checking"):BSP_LANG("未同步","Not synced");
        lv_label_set_text_fmt(body,BSP_LANG("%s\n%s\n时间: %s%s\n可用空间: %lu KB","%s\n%s\n%s%s\nFree: %lu KB"),
                              detail,s.serial,clock,zone,(unsigned long)s.free_kb);
#else
        lv_obj_set_y(body,95+2*(meeting_font_16.line_height+5));
        lv_label_set_text_fmt(body,BSP_LANG("\n设备编号\n%s\n时间: %s%s\n可用空间: %lu KB", "Device ID\n%s\nClock: %s\n%s\nFree: %lu KB"),
                              s.serial,
                              s.time_synced?BSP_LANG("已同步", "Synced"):s.time_checking?BSP_LANG("检查中", "Checking"):BSP_LANG("未同步", "Not synced"),zone,(unsigned long)s.free_kb);
#endif
        lv_label_set_text(footer,s.toast[0]?sc_ui_toast_text(s.toast):s.config_ble_active?BSP_LANG("长按 OK 取消", "Hold OK to cancel"):BSP_LANG("长按 OK 启用蓝牙配置", "Hold OK for Bluetooth"));
    }
}

static void create_recording_panel(lv_obj_t *screen)
{
    recording_panel = lv_obj_create(screen);
    lv_obj_remove_style_all(recording_panel);
    lv_obj_set_pos(recording_panel, 0, 78);
    lv_obj_set_size(recording_panel, lv_pct(100), RING_DIAMETER);
    lv_obj_remove_flag(recording_panel, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);

    recording_ring = lv_arc_create(recording_panel);
    lv_obj_remove_style_all(recording_ring);
    lv_obj_remove_flag(recording_ring, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(recording_ring, RING_DIAMETER, RING_DIAMETER);
    lv_obj_center(recording_ring);
    lv_arc_set_bg_angles(recording_ring, 0, 360);
    lv_arc_set_rotation(recording_ring, 270);
    lv_arc_set_range(recording_ring, 0, 100);
    lv_obj_set_style_arc_width(recording_ring, RING_WIDTH, LV_PART_MAIN);
    lv_obj_set_style_arc_color(recording_ring, lv_color_hex(RING_TRACK), LV_PART_MAIN);
    lv_obj_set_style_arc_width(recording_ring, RING_WIDTH, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(recording_ring, lv_color_hex(BLUE), LV_PART_INDICATOR);
    lv_arc_set_value(recording_ring, 0);

    recording_clock = make_text(recording_panel, &lv_font_montserrat_32, 0,
                                (RING_DIAMETER - lv_font_montserrat_32.line_height) / 2, lv_pct(100), INK);
    lv_obj_set_style_text_align(recording_clock, LV_TEXT_ALIGN_CENTER, 0);
    recording_state = make_text(recording_panel, &meeting_font_16, 0, RING_DIAMETER / 2 + 25, lv_pct(100), MUTED);
    lv_obj_set_style_text_align(recording_state, LV_TEXT_ALIGN_CENTER, 0);
}

esp_err_t sc_ui_init(void)
{
    lv_obj_t *screen=lv_obj_create(NULL);lv_obj_set_scrollable(screen,false);
    lv_obj_set_style_bg_color(screen,lv_color_hex(BG),0);
    lv_obj_set_style_bg_opa(screen,LV_OPA_COVER,0);
    network_icon=make_text(screen,LV_FONT_DEFAULT,20,20,19,BLUE);
    static const lv_point_precise_t slash_points[]={{0,15},{16,0}};
    wifi_slash=lv_line_create(screen);
    lv_line_set_points(wifi_slash,slash_points,2);
    lv_obj_set_pos(wifi_slash,20,21);
    lv_obj_set_style_line_width(wifi_slash,2,0);
    lv_obj_set_style_line_color(wifi_slash,lv_color_hex(BLUE),0);

    lv_obj_t *battery_frame=lv_obj_create(screen);
    lv_obj_set_pos(battery_frame,195,22);lv_obj_set_size(battery_frame,22,12);
    lv_obj_set_scrollable(battery_frame,false);
    lv_obj_set_style_bg_opa(battery_frame,LV_OPA_TRANSP,0);
    lv_obj_set_style_border_color(battery_frame,lv_color_hex(BLUE),0);
    lv_obj_set_style_border_width(battery_frame,1,0);
    lv_obj_set_style_radius(battery_frame,2,0);
    lv_obj_t *battery_tip=lv_obj_create(screen);
    lv_obj_set_pos(battery_tip,217,26);lv_obj_set_size(battery_tip,3,4);
    lv_obj_set_scrollable(battery_tip,false);
    lv_obj_set_style_bg_color(battery_tip,lv_color_hex(BLUE),0);
    lv_obj_set_style_bg_opa(battery_tip,LV_OPA_COVER,0);
    lv_obj_set_style_border_width(battery_tip,0,0);lv_obj_set_style_radius(battery_tip,1,0);
    battery_fill=lv_obj_create(screen);
    lv_obj_set_pos(battery_fill,197,24);lv_obj_set_size(battery_fill,18,8);
    lv_obj_set_scrollable(battery_fill,false);
    lv_obj_set_style_bg_color(battery_fill,lv_color_hex(BLUE),0);
    lv_obj_set_style_bg_opa(battery_fill,LV_OPA_COVER,0);
    lv_obj_set_style_border_width(battery_fill,0,0);lv_obj_set_style_radius(battery_fill,0,0);
    battery_unknown=make_text(screen,&meeting_font_16,201,20,12,BLUE);
    lv_label_set_text(battery_unknown,"?");
    title=make_text(screen,&meeting_font_16,20,55,200,INK);
    body=make_text(screen,&meeting_font_16,20,95,200,INK);
    create_recording_panel(screen);
    config_wifi_row=make_text(screen,&meeting_font_16,20,95,BSP_LANG(200, 120),INK);
    config_wifi_name=make_text(screen,&meeting_font_16,NAME_X,95,220-NAME_X,INK);
    lv_label_set_long_mode(config_wifi_name,LV_LABEL_LONG_MODE_SCROLL_CIRCULAR);
    config_ble_row=make_text(screen,&meeting_font_16,20,95+meeting_font_16.line_height+5,BSP_LANG(200, 120),INK);
    config_ble_name=make_text(screen,&meeting_font_16,NAME_X,95+meeting_font_16.line_height+5,220-NAME_X,INK);
    lv_label_set_long_mode(config_ble_name,LV_LABEL_LONG_MODE_SCROLL_CIRCULAR);
#if CONFIG_MEETING_SERVICE_EXPERIMENTAL
    /* Four fixed 23px rows plus the existing four device-detail lines fit
     * above the footer. Keep service state visible while long hosts scroll. */
    int step=meeting_font_16.line_height+3;
    lv_obj_set_y(config_wifi_row,85);
    lv_obj_set_y(config_wifi_name,85);
    lv_obj_set_y(config_ble_row,85+step);
    lv_obj_set_y(config_ble_name,85+step);
    config_service_row=make_text(screen,&meeting_font_16,20,85+2*step,200,INK);
    config_service_host=make_text(screen,&meeting_font_16,20,85+3*step,200,BLUE);
    lv_label_set_long_mode(config_service_host,LV_LABEL_LONG_MODE_SCROLL_CIRCULAR);
#endif
#if BSP_ENGLISH
    export_name=make_text(screen,&meeting_font_16,20,120,200,INK);
    export_key=make_text(screen,&meeting_font_16,20,170,200,INK);
    lv_label_set_long_mode(export_name,LV_LABEL_LONG_MODE_SCROLL_CIRCULAR);
    lv_label_set_long_mode(export_key,LV_LABEL_LONG_MODE_SCROLL_CIRCULAR);
#endif
    footer=make_text(screen,&meeting_font_16,20,BSP_LANG(282, 286),200,MUTED);
    lv_screen_load(screen);
    refresh(NULL);
    lv_timer_create(refresh, 200, NULL);
    lv_timer_create(refresh_recording_level, 80, NULL);
    return ESP_OK;
}
void sc_ui_page_step(int delta)
{
    int page=atomic_load(&page_request);page=(page+delta+3)%3;atomic_store(&page_request,page);
}
bool sc_ui_device_page(void){return atomic_load(&page_request)==2;}
bool sc_ui_wifi_page(void){return atomic_load(&keep_awake);}
bool sc_ui_handle_key(bsp_btn_t btn,bsp_btn_ev_t event)
{
    if(event!=BSP_BTN_CLICK&&event!=BSP_BTN_LONG)return false;
    sc_snapshot_t s;sc_core_snapshot(&s);
    if(s.setup.state!=MEETING_SETUP_IDLE||!s.storage_ready||s.link>=SC_LINK_WIFI_PENDING)return false;
    if(s.delete_review_busy||s.delete_review.stage!=MEETING_DELETE_UI_IDLE){
        if(btn==BSP_BTN_OK&&event==BSP_BTN_LONG&&!s.delete_commit_busy)(void)sc_core_cancel_delete_review();
        else if(btn==BSP_BTN_OK&&event==BSP_BTN_CLICK&&!s.delete_review_busy)(void)sc_core_confirm_delete_review();
        return true;
    }
    if(atomic_load(&page_request)!=1||s.rec_status!=SC_REC_STOPPED)return false;
    int selected=atomic_load(&selected_index);
    if(selected<0){
        if(btn==BSP_BTN_OK&&event==BSP_BTN_CLICK){if(s.file_count){atomic_store(&displayed_selection_id,0);atomic_store(&selected_index,0);}return true;}
        return false;
    }
    if(!s.file_count){atomic_store(&selected_index,-1);return true;}
    if((uint32_t)selected>=s.file_count)selected=(int)s.file_count-1;
    if(event==BSP_BTN_CLICK&&(btn==BSP_BTN_UP||btn==BSP_BTN_DOWN)){
        int count=(int)s.file_count;selected=(selected+(btn==BSP_BTN_UP?-1:1)+count)%count;atomic_store(&displayed_selection_id,0);atomic_store(&selected_index,selected);return true;
    }
    if(btn==BSP_BTN_OK&&event==BSP_BTN_CLICK){atomic_store(&displayed_selection_id,0);atomic_store(&selected_index,-1);return true;}
    if(btn==BSP_BTN_OK&&event==BSP_BTN_LONG){
        sc_file_entry_t file;uint32_t displayed=atomic_load(&displayed_selection_id);
        if(displayed&&sc_core_files_range((size_t)selected,&file,1)==1&&file.file_id==displayed)
            (void)sc_core_review_delete(file.file_id);
        return true;
    }
    return true;
}

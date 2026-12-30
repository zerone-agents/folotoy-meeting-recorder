#pragma once
#include <stdint.h>
#include <stdbool.h>
typedef int esp_err_t;
typedef void *esp_http_client_handle_t;
typedef struct {
    const char *url,*common_name;
    bool disable_auto_redirect,skip_cert_common_name_check;
    int timeout_ms;
    esp_err_t (*crt_bundle_attach)(void *);
} esp_http_client_config_t;
enum { ESP_OK=0, ESP_FAIL=-1, HTTP_METHOD_GET=0 };
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *);
int esp_http_client_set_header(esp_http_client_handle_t,const char *,const char *);
int esp_http_client_set_method(esp_http_client_handle_t,int);
int esp_http_client_open(esp_http_client_handle_t,int);
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t);
int esp_http_client_get_status_code(esp_http_client_handle_t);
int esp_http_client_read(esp_http_client_handle_t,char *,int);
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t);
int esp_http_client_cleanup(esp_http_client_handle_t);

#pragma once
#include <stdbool.h>
#include <stddef.h>
bool usb_serial_jtag_is_connected(void);
int usb_serial_jtag_write_bytes(const void *,size_t,unsigned);
int usb_serial_jtag_read_bytes(void *,size_t,unsigned);

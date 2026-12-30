#!/usr/bin/env bash
set -eu
mbed="${IDF_PATH:?}/components/mbedtls/mbedtls"
"${CC:-cc}" -std=c11 -Wall -Wextra -Werror -shared -fPIC -Imain -I"$mbed/include" \
    tests/meeting/service_wire_bridge.c main/meeting_service_{txn,slots,budget}.c "$mbed/library/sha256.c" "$mbed/library/platform_util.c" -o "$1/wire.so"
PYTHONDONTWRITEBYTECODE=1 python3 tests/meeting/service_wire.py "$1/wire.so"

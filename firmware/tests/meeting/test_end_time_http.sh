#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
node_bin="${NODE:-node}"
"$node_bin" -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(major<22||(major===22&&minor<13))throw Error("Node >=22.13 required")'
: "${IDF_PATH:?Activate ESP-IDF 5.5.3 before the cross-language gate}"
cjson="$IDF_PATH/components/json/cJSON"
test -f "$cjson/cJSON.c"
work="$(mktemp -d "${TMPDIR:-/tmp}/meeting-end-http.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
"${CC:-cc}" -std=c11 -Wall -Wextra -Werror -I"$root/firmware/main" -I"$cjson" \
 "$root/firmware/tests/meeting/test_end_time_receipt_bridge.c" \
 "$root/firmware/main/meeting_receipt_json.c" "$root/firmware/main/meeting_receipt.c" \
 "$root/firmware/main/meeting_confirmation.c" "$cjson/cJSON.c" -lm -o "$work/receipt-bridge"

# Exercise the actual frozen old server, not only a route-rejection fixture.
baseline=c6a0945ad10d0cb96247d4e6242b32518a03fe2e
test "$(git -C "$root" rev-parse "$baseline^{commit}")" = "$baseline"
git -C "$root" archive "$baseline" server | tar -x -C "$work"
if cmp -s "$root/server/package-lock.json" "$work/server/package-lock.json" && \
   cmp -s "$root/server/scripts/patch-agent-sdk.mjs" "$work/server/scripts/patch-agent-sdk.mjs"; then
 test -d "$root/server/node_modules/@hono/node-server"
 ln -s "$root/server/node_modules" "$work/server/node_modules"
else
 # Isolated baseline dependency installation preserves its own lockfile.
 (cd "$work/server" && PATH="$(dirname "$node_bin"):$PATH" npm ci --no-audit --no-fund)
fi
MEETING_TEST_RECEIPT_BRIDGE="$work/receipt-bridge" MEETING_TEST_LEGACY_SERVER="$work/server" \
 "$node_bin" --test "$root/server/test/recording-end-http.test.mjs"

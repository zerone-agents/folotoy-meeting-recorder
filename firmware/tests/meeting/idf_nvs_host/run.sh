#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
nvs="${IDF_PATH:?}/components/nvs_flash"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
"${CXX:-c++}" -std=c++17 -DLINUX_TARGET -DNO_DEBUG_STORAGE -I. -I"$nvs/include" -I"$nvs/src" -I"$nvs/private_include" \
  "$nvs"/src/nvs_{storage,page,pagemanager,types,item_hash_list}.cpp probe.cpp -lz -o "$build/probe"
"$build/probe"

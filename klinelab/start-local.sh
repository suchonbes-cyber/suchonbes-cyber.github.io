#!/bin/sh
# KLINELAB local test server (Mac/Linux)
cd "$(dirname "$0")"
echo 'KLINELAB (local test): http://localhost:8080/'
python3 -m http.server 8080 --bind 127.0.0.1

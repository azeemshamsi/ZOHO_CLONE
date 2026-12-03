#!/usr/bin/env bash
# Probe only (step 0): what the server has, so the test copy can be sized to never starve live. Read-only.
echo "== server"; uname -m; lsb_release -ds 2>/dev/null; nproc; free -m; df -h / /opt 2>/dev/null | sed 1d
echo "== live service limits"; systemctl show ordexago -p MemoryCurrent -p CPUUsageNSec -p Nice 2>/dev/null
echo "== top memory"; ps -eo rss,comm --sort=-rss | head -6
echo "== public IP (for the test.ordexago.com A record)"; dig +short ordexago.com 2>/dev/null || getent hosts ordexago.com
echo "== mongod present?"; command -v mongod || echo "no mongod"; ls /etc/apt/sources.list.d/ 2>/dev/null
echo "== nginx sites"; ls /etc/nginx/sites-enabled/

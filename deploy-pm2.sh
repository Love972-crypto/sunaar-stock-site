#!/usr/bin/env bash
# Run on the VPS after extracting the package into /opt/sunaar-stock-site.
# Starts (or restarts) the stock site under pm2, saves the pm2 list, then tails its log.
set -e
cd "$(dirname "$0")"
pm2 startOrRestart ecosystem.config.cjs
pm2 save
echo "pm2 boot service (pm2-root): $(systemctl is-enabled pm2-root 2>&1 || true)"
pm2 ls
pm2 logs sunaar-stock-site --lines 40

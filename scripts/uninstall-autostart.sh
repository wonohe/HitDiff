#!/bin/bash
# install-autostart.sh で登録した自動起動を解除し、サーバーを止める
set -euo pipefail

LABEL="local.drum-sounds-app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if [ -f "$PLIST" ]; then
  rm "$PLIST"
  echo "自動起動を解除し、サーバーを止めました。"
else
  echo "自動起動は登録されていません。"
fi

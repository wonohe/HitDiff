#!/bin/bash
# Drum sounds app のサーバーを、Mac にログインしたときに自動で起動するよう登録する（launchd）
#   使い方: scripts/install-autostart.sh            登録して起動する
#          scripts/install-autostart.sh --dry-run  登録する内容（plist）を表示するだけ
set -euo pipefail

LABEL="local.drum-sounds-app"
PORT="${PORT:-8765}"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UVICORN="$APP_DIR/.venv/bin/uvicorn"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/drum-sounds-app.log"
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

if [ ! -x "$UVICORN" ]; then
  echo "エラー: $UVICORN が見つかりません。先にプロジェクトのフォルダで uv sync を実行してください。" >&2
  exit 1
fi
FFMPEG="$(command -v ffmpeg || true)"
if [ -z "$FFMPEG" ]; then
  echo "エラー: ffmpeg が見つかりません。brew install ffmpeg でインストールしてください。" >&2
  exit 1
fi

# launchd から起動したプロセスには、ターミナルの PATH が引き継がれないため明示する
PATH_VALUE="$(dirname "$FFMPEG"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# 環境変数で指定している API キーがあれば引き継ぐ（Claude API のキーは設定画面でも指定できる）
EXTRA_ENV=""
if [ -n "${BRAVE_SEARCH_API_KEY:-}" ]; then
  EXTRA_ENV="$EXTRA_ENV
    <key>BRAVE_SEARCH_API_KEY</key><string>$BRAVE_SEARCH_API_KEY</string>"
fi

PLIST_CONTENT="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$UVICORN</string>
    <string>app.main:app</string>
    <string>--host</string><string>127.0.0.1</string>
    <string>--port</string><string>$PORT</string>
  </array>
  <key>WorkingDirectory</key><string>$APP_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH_VALUE</string>$EXTRA_ENV
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>"

if [ "$DRY_RUN" = 1 ]; then
  echo "$PLIST_CONTENT"
  exit 0
fi

DOMAIN="gui/$(id -u)"
# 登録済みなら一度止めてから登録し直す
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
sleep 1

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "エラー: ポート $PORT は別のプロセスが使っています。手動で起動したサーバーを止めてから、もう一度実行してください。" >&2
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >&2 || true
  exit 1
fi

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
echo "$PLIST_CONTENT" > "$PLIST"
chmod 600 "$PLIST"
plutil -lint "$PLIST" >/dev/null
launchctl bootstrap "$DOMAIN" "$PLIST"

echo "サーバーを起動しています…"
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/api/settings" >/dev/null 2>&1; then
    echo "起動しました: http://localhost:$PORT"
    echo "以後、Mac にログインすると自動で起動します。ログ: $LOG"
    exit 0
  fi
  sleep 1
done
echo "起動を確認できませんでした。ログを確認してください: $LOG" >&2
exit 1

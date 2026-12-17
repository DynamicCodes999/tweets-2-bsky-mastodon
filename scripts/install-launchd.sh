#!/usr/bin/env bash
# Native macOS launchd installer for tweets-2-bsky-mastodon (no Docker required).
# Installs a LaunchAgent that starts automatically on login and restarts on crash.
#
# Usage:
#   ./scripts/install-launchd.sh              # Install and start LaunchAgent
#   ./scripts/install-launchd.sh --status     # Check LaunchAgent status
#   ./scripts/install-launchd.sh --uninstall  # Unload and remove LaunchAgent

set -euo pipefail

LABEL="com.tweets2bskymastodon.agent"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_FILE="${PLIST_DIR}/${LABEL}.plist"
LOG_DIR="${APP_DIR}/data/runtime"
ACTION="install"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --status) ACTION="status"; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help)
      echo "Usage: $0 [--status|--uninstall]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1"
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "❌ This script is for macOS (launchd). On Linux, use ./scripts/install-systemd.sh."
  exit 1
fi

if [[ "$ACTION" == "status" ]]; then
  launchctl list | grep "$LABEL" || echo "Not running ($LABEL)."
  exit 0
fi

if [[ "$ACTION" == "uninstall" ]]; then
  launchctl unload "$PLIST_FILE" 2>/dev/null || true
  rm -f "$PLIST_FILE"
  echo "✅ Uninstalled macOS LaunchAgent (${LABEL})."
  exit 0
fi

BUN_BIN="$(command -v bun || echo "${HOME}/.bun/bin/bun")"
if [[ ! -x "$BUN_BIN" ]]; then
  echo "📦 Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  BUN_BIN="${HOME}/.bun/bin/bun"
fi

echo "🔨 Installing dependencies and building..."
cd "$APP_DIR"
"$BUN_BIN" install
"$BUN_BIN" run build

mkdir -p "$PLIST_DIR" "$LOG_DIR"

cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BUN_BIN}</string>
    <string>${APP_DIR}/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${APP_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/launchd.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/launchd.stderr.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>PATH</key>
    <string>$(dirname "$BUN_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
EOF

launchctl unload "$PLIST_FILE" 2>/dev/null || true
launchctl load -w "$PLIST_FILE"

echo ""
echo "✅ macOS LaunchAgent installed and running (${LABEL})!"
echo "   Stdout: tail -f ${LOG_DIR}/launchd.stdout.log"
echo "   Stderr: tail -f ${LOG_DIR}/launchd.stderr.log"
echo "   Remove: $0 --uninstall"

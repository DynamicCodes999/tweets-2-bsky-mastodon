#!/usr/bin/env bash
# Native Linux systemd installer for tweets-2-bsky-mastodon (no Docker required).
# Installs a persistent background service that starts automatically on boot
# and restarts automatically if it ever crashes.
#
# Usage:
#   ./scripts/install-systemd.sh              # Install user-level service (no sudo needed)
#   ./scripts/install-systemd.sh --system     # Install system-wide service (uses sudo)
#   ./scripts/install-systemd.sh --status     # Check service status
#   ./scripts/install-systemd.sh --uninstall  # Stop and remove the service

set -euo pipefail

SERVICE_NAME="tweets-2-bsky-mastodon"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MODE="user"
ACTION="install"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) MODE="user"; shift ;;
    --system) MODE="system"; shift ;;
    --status) ACTION="status"; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help)
      echo "Usage: $0 [--user|--system] [--status|--uninstall]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1"
      exit 1
      ;;
  esac
done

if ! command -v systemctl >/dev/null 2>&1; then
  echo "❌ systemctl not found. On macOS, use ./scripts/install-launchd.sh instead."
  exit 1
fi

resolve_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
  elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
    printf '%s\n' "${HOME}/.bun/bin/bun"
  else
    echo ""
  fi
}

if [[ "$MODE" == "user" ]]; then
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  UNIT_FILE="${UNIT_DIR}/${SERVICE_NAME}.service"
  CTL=(systemctl --user)
else
  UNIT_DIR="/etc/systemd/system"
  UNIT_FILE="${UNIT_DIR}/${SERVICE_NAME}.service"
  CTL=(sudo systemctl)
fi

if [[ "$ACTION" == "status" ]]; then
  "${CTL[@]}" status "${SERVICE_NAME}.service" --no-pager || true
  exit 0
fi

if [[ "$ACTION" == "uninstall" ]]; then
  "${CTL[@]}" disable --now "${SERVICE_NAME}.service" 2>/dev/null || true
  if [[ "$MODE" == "user" ]]; then
    rm -f "$UNIT_FILE"
  else
    sudo rm -f "$UNIT_FILE"
  fi
  "${CTL[@]}" daemon-reload
  echo "✅ Uninstalled ${SERVICE_NAME}.service (${MODE})."
  exit 0
fi

BUN_BIN="$(resolve_bun)"
if [[ -z "$BUN_BIN" ]]; then
  echo "📦 Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  BUN_BIN="${HOME}/.bun/bin/bun"
fi

echo "🔨 Installing dependencies and building..."
cd "$APP_DIR"
"$BUN_BIN" install
"$BUN_BIN" run build

UNIT_CONTENT="[Unit]
Description=tweets-2-bsky-mastodon autonomous X -> Bluesky & Mastodon cross-poster
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=${BUN_BIN} ${APP_DIR}/dist/index.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
Environment=PATH=$(dirname "$BUN_BIN"):/usr/local/bin:/usr/bin:/bin
$( [[ "$MODE" == "system" ]] && echo "User=$(whoami)" )

[Install]
WantedBy=$( [[ "$MODE" == "user" ]] && echo "default.target" || echo "multi-user.target" )
"

if [[ "$MODE" == "user" ]]; then
  mkdir -p "$UNIT_DIR"
  printf '%s' "$UNIT_CONTENT" > "$UNIT_FILE"
  "${CTL[@]}" daemon-reload
  "${CTL[@]}" enable --now "${SERVICE_NAME}.service"
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$(whoami)" 2>/dev/null || true
  fi
else
  printf '%s' "$UNIT_CONTENT" | sudo tee "$UNIT_FILE" >/dev/null
  "${CTL[@]}" daemon-reload
  "${CTL[@]}" enable --now "${SERVICE_NAME}.service"
fi

echo ""
echo "✅ ${SERVICE_NAME}.service installed and running (${MODE} mode)!"
echo "   Logs:   journalctl $( [[ "$MODE" == "user" ]] && echo "--user " )-u ${SERVICE_NAME} -f"
echo "   Status: $0 --${MODE} --status"
echo "   Stop:   ${CTL[*]} stop ${SERVICE_NAME}.service"

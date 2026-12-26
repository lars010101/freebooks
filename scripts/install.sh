#!/usr/bin/env bash
# freeBooks — install or update on Linux and macOS (#331).
#
#   curl -fsSL https://raw.githubusercontent.com/lars010101/freebooks/main/scripts/install.sh | bash
#   (or, from a clone:  bash scripts/install.sh)
#
# What it does, and nothing else:
#   1. checks for git and Node.js 20 or newer (tells you how to get them);
#   2. puts freeBooks in ~/freebooks (FREEBOOKS_HOME), or updates it there,
#      at the newest release (vX.Y.Z tag) — or main when there is none yet;
#   3. installs its packages (npm ci, production only);
#   4. adds a `freebooks` command to ~/.local/bin that starts the app and
#      opens it in your browser;
#   5. with --service: starts freeBooks at login (systemd user service on
#      Linux, LaunchAgent on macOS).
#
# Run it again to update; your data (~/.freebooks) is never touched, and the
# database is backed up before any upgrade. freeBooks listens on this
# computer only (127.0.0.1).
set -euo pipefail

DIR="${FREEBOOKS_HOME:-$HOME/freebooks}"
REPO="${FREEBOOKS_REPO:-https://github.com/lars010101/freebooks}"
BIN="${FREEBOOKS_BIN:-$HOME/.local/bin}"
SERVICE=0
for a in "$@"; do
  case "$a" in
    --service) SERVICE=1 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $a" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf 'freeBooks install: %s\n' "$*" >&2; exit 1; }

# ── 1. Requirements ─────────────────────────────────────────────────────────
command -v git >/dev/null || fail "git is needed. Install it (macOS: xcode-select --install; Debian/Ubuntu: sudo apt install git; Fedora: sudo dnf install git)."
command -v node >/dev/null || fail "Node.js 20 or newer is needed: https://nodejs.org (or your package manager)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js 20 or newer is needed (you have $(node -v)): https://nodejs.org"
command -v npm >/dev/null || fail "npm is needed (it comes with Node.js)."

# ── 2. Get or update the code ───────────────────────────────────────────────
if [ -d "$DIR/.git" ]; then
  say "Updating freeBooks in $DIR"
  git -C "$DIR" fetch --quiet --tags origin
else
  [ -e "$DIR" ] && fail "$DIR exists and is not a freeBooks folder. Set FREEBOOKS_HOME to another folder."
  say "Downloading freeBooks to $DIR"
  git clone --quiet "$REPO" "$DIR"
fi
LATEST_TAG="$(git -C "$DIR" tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n1)"
if [ -n "$LATEST_TAG" ]; then
  git -C "$DIR" checkout --quiet "$LATEST_TAG"
  say "Version ${LATEST_TAG#v}"
else
  git -C "$DIR" checkout --quiet main
  git -C "$DIR" merge --quiet --ff-only origin/main
  say "No release yet: using the latest development version"
fi

# ── 3. Packages ─────────────────────────────────────────────────────────────
say "Installing packages (a minute or two the first time)"
( cd "$DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error \
  && npm ci --omit=dev --prefix api --no-audit --no-fund --loglevel=error )

# ── 4. The freebooks command ────────────────────────────────────────────────
mkdir -p "$BIN"
cat > "$BIN/freebooks" <<EOF
#!/bin/sh
# freeBooks launcher (scripts/install.sh). Starts the app and opens it.
cd "$DIR" && exec node api/src/index.js --open "\$@"
EOF
chmod +x "$BIN/freebooks"
mkdir -p "$HOME/.freebooks" && chmod 700 "$HOME/.freebooks"

# ── 5. Start at login (optional) ────────────────────────────────────────────
if [ "$SERVICE" = 1 ]; then
  NODE_BIN="$(command -v node)"
  if [ "$(uname)" = "Darwin" ]; then
    PL="$HOME/Library/LaunchAgents/com.freebooks.app.plist"
    mkdir -p "$(dirname "$PL")"
    cat > "$PL" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.freebooks.app</string>
  <key>ProgramArguments</key><array><string>$NODE_BIN</string><string>$DIR/api/src/index.js</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/.freebooks/freebooks.log</string>
  <key>StandardErrorPath</key><string>$HOME/.freebooks/freebooks.log</string>
</dict></plist>
EOF
    launchctl unload "$PL" 2>/dev/null || true
    launchctl load "$PL"
    say "freeBooks starts at login (LaunchAgent com.freebooks.app)."
  else
    UNIT="$HOME/.config/systemd/user/freebooks.service"
    mkdir -p "$(dirname "$UNIT")"
    cat > "$UNIT" <<EOF
[Unit]
Description=freeBooks
After=network.target

[Service]
WorkingDirectory=$DIR
ExecStart=$NODE_BIN $DIR/api/src/index.js
Restart=on-failure

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now freebooks.service
    systemctl --user restart freebooks.service
    say "freeBooks starts at login (systemctl --user status freebooks)."
  fi
fi

echo
say "Done."
if [ "$SERVICE" = 1 ]; then
  echo "Open http://localhost:3000 in your browser."
else
  echo "Start it with:  freebooks      (it opens http://localhost:3000)"
  case ":$PATH:" in *":$BIN:"*) ;; *) echo "($BIN is not on your PATH yet: run $BIN/freebooks, or add it to PATH.)" ;; esac
fi
echo "Your data: ~/.freebooks — backed up daily to ~/.freebooks/backups (Settings → System)."

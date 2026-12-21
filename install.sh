#!/usr/bin/env bash
# Installs or updates Persimmon on a Linux server, with Node.js and Claude Code
# if they are missing. Run it as the user Claude should work as.
set -euo pipefail

# Everything is in a function so a download cut short can't run half a script.
main() {
  local sudo=""
  [ "$(id -u)" -eq 0 ] || sudo="sudo"

  if ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null; then
    echo "Installing Node.js 22..."
    if command -v apt-get >/dev/null; then
      curl -fsSL https://deb.nodesource.com/setup_22.x | $sudo bash -
      $sudo apt-get install -y nodejs
    elif command -v dnf >/dev/null; then
      curl -fsSL https://rpm.nodesource.com/setup_22.x | $sudo bash -
      $sudo dnf install -y nodejs
    else
      echo "Install Node.js 20 or newer, then run this again." >&2
      exit 1
    fi
  fi

  if ! command -v claude >/dev/null && [ ! -x "$HOME/.local/bin/claude" ]; then
    echo "Installing Claude Code..."
    curl -fsSL https://claude.ai/install.sh | bash
  fi

  echo "Installing Persimmon..."
  local package="https://github.com/Aiden-Jun/persimmon/archive/refs/heads/main.tar.gz"
  # A Node.js from nvm or similar has a global folder you own; the system one needs root.
  if [ -w "$(npm prefix -g)/lib" ]; then npm install -g "$package"; else $sudo npm install -g "$package"; fi

  if [ -f /etc/systemd/system/persimmon.service ]; then
    persimmon service restart
    echo "Updated."
  else
    echo
    echo "Installed. Next, run: persimmon setup"
  fi
}

main

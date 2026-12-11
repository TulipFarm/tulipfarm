#!/bin/sh
set -eu

PACKAGE="@tulipfarm/cli"
PREFIX="${TULIPFARM_INSTALL_PREFIX:-$HOME/.local/lib/tulipfarm-cli}"
BIN_DIR="${TULIPFARM_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22 or newer is required. Install Node.js (https://nodejs.org) or use Homebrew: brew install tulipfarm/tap/tulipfarm" >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js $NODE_MAJOR detected; Node.js 22+ is required." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required to install $PACKAGE." >&2
  exit 1
fi

mkdir -p "$PREFIX" "$BIN_DIR"
npm install --prefix "$PREFIX" --no-audit --no-fund "$PACKAGE@latest"
ln -sf "$PREFIX/node_modules/.bin/tulipfarm" "$BIN_DIR/tulipfarm"

echo ""
echo "Installed tulipfarm to $BIN_DIR/tulipfarm"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "Add $BIN_DIR to your PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\")"
    ;;
esac
echo "Run: tulipfarm web"

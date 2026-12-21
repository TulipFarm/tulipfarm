#!/bin/sh
set -eu

REPO="TulipFarm/tulipfarm"
VERSION="${TULIPFARM_VERSION:-latest}"
BIN_DIR="${TULIPFARM_BIN_DIR:-$HOME/.local/bin}"

OS=$(uname -s)
ARCH=$(uname -m)

case "$OS/$ARCH" in
  Darwin/arm64|Darwin/aarch64) TARGET="aarch64-apple-darwin" ;;
  Darwin/x86_64)               TARGET="x86_64-apple-darwin" ;;
  Linux/x86_64|Linux/amd64)    TARGET="x86_64-unknown-linux-musl" ;;
  Linux/aarch64|Linux/arm64)   TARGET="aarch64-unknown-linux-musl" ;;
  *)
    echo "Error: Unsupported platform $OS/$ARCH." >&2
    exit 1
    ;;
esac

MISSING=""
for cmd in curl mktemp tar install; do
  command -v "$cmd" >/dev/null 2>&1 || MISSING="$MISSING $cmd"
done
if [ -n "$MISSING" ]; then
  echo "Error: Required commands not found:$MISSING" >&2
  exit 1
fi

if [ "$VERSION" = "latest" ]; then
  URL="https://github.com/$REPO/releases/latest/download/tulipfarm-$TARGET.tar.gz"
else
  URL="https://github.com/$REPO/releases/download/cli-v$VERSION/tulipfarm-$TARGET.tar.gz"
fi

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading tulipfarm ($TARGET)..."
curl -fsSL "$URL" -o "$TMP_DIR/tulipfarm.tar.gz"
tar -xzf "$TMP_DIR/tulipfarm.tar.gz" -C "$TMP_DIR"

mkdir -p "$BIN_DIR"
install -m 755 "$TMP_DIR/tulipfarm" "$BIN_DIR/tulipfarm"

echo ""
echo "Installed tulipfarm to $BIN_DIR/tulipfarm"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "Add $BIN_DIR to your PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\")"
    ;;
esac
echo "Run: tulipfarm web"

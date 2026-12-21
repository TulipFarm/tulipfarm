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

HASH_CMD=sha256sum
if [ "$OS" = Darwin ]; then HASH_CMD=shasum; fi
MISSING=""
for cmd in curl mktemp tar install awk "$HASH_CMD"; do
  command -v "$cmd" >/dev/null 2>&1 || MISSING="$MISSING $cmd"
done
if [ -n "$MISSING" ]; then
  echo "Error: Required commands not found:$MISSING" >&2
  exit 1
fi

if [ "$VERSION" = "latest" ]; then
  LATEST=$(curl -fsSL -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")
  case "$LATEST" in
    "https://github.com/$REPO/releases/tag/cli-v"*) VERSION=${LATEST##*/cli-v} ;;
    *) echo "Error: Cannot resolve latest CLI release." >&2; exit 1 ;;
  esac
fi
RELEASE="https://github.com/$REPO/releases/download/cli-v$VERSION"
ASSET="tulipfarm-$TARGET.tar.gz"

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading tulipfarm ($TARGET)..."
curl -fsSL "$RELEASE/$ASSET" -o "$TMP_DIR/tulipfarm.tar.gz"
curl -fsSL "$RELEASE/SHA256SUMS.txt" -o "$TMP_DIR/SHA256SUMS.txt"
if [ "$OS" = Darwin ]; then
  HASH=$(shasum -a 256 < "$TMP_DIR/tulipfarm.tar.gz")
else
  HASH=$(sha256sum < "$TMP_DIR/tulipfarm.tar.gz")
fi
if ! awk -v asset="$ASSET" -v digest="${HASH%% *}" '
  { sub(/\r$/, "") }
  $2 == asset {
    count++
    valid = length(digest) == 64 && digest ~ /^[a-f0-9]+$/ && tolower($1) == digest && $0 == ($1 "  " asset)
  }
  END { exit !(count == 1 && valid) }
' "$TMP_DIR/SHA256SUMS.txt"; then
  echo "Error: SHA256 verification failed for $ASSET." >&2
  exit 1
fi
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

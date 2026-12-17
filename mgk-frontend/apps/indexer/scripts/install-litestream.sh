#!/usr/bin/env bash
# Installs a pinned, checksum-verified Litestream binary for the Render build.
# Bump both values together from the release's checksums.txt.
set -euo pipefail

VERSION=0.5.21
SHA256=c6bf22d41d4d33a1b7bdcab72babba74f412d20b3404ac4079dd32902c914cb6
DEST="$(cd "$(dirname "$0")/.." && pwd)/bin"
TARBALL="litestream-${VERSION}-linux-x86_64.tar.gz"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/$TARBALL" "https://github.com/benbjohnson/litestream/releases/download/v${VERSION}/${TARBALL}"
echo "${SHA256}  $tmp/$TARBALL" | sha256sum -c -
mkdir -p "$DEST"
tar -xzf "$tmp/$TARBALL" -C "$DEST" litestream
"$DEST/litestream" version

#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION=$(grep -m1 '^version = ' "$ROOT_DIR/Cargo.toml" | cut -d '"' -f2)
TARGET_DIR="$ROOT_DIR/target/release"
DIST_DIR="$ROOT_DIR/dist"

echo "==> Packaging PreBase CLI v${VERSION}..."

# Ensure binary is built
"$ROOT_DIR/scripts/build.sh"

mkdir -p "$DIST_DIR"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
PACKAGE_NAME="prebase-v${VERSION}-${OS}-${ARCH}"
PACKAGE_PATH="${DIST_DIR}/${PACKAGE_NAME}.tar.gz"

echo "--> Archiving ${PACKAGE_NAME}..."
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/prebase-pkg.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT
cp "$TARGET_DIR/prebase" "$STAGE_DIR/prebase"
chmod 755 "$STAGE_DIR/prebase"
cp "$ROOT_DIR/LICENSE" "$STAGE_DIR/LICENSE"
cp "$ROOT_DIR/NOTICE.md" "$STAGE_DIR/NOTICE.md"
COPYFILE_DISABLE=1 tar -czf "$PACKAGE_PATH" -C "$STAGE_DIR" prebase LICENSE NOTICE.md

# Verify archive integrity, exact member allowlist, and non-emptiness
ACTUAL_MEMBERS="$(tar -tzf "$PACKAGE_PATH" | sed 's|^\./||' | LC_ALL=C sort)"
EXPECTED_MEMBERS="$(printf 'LICENSE\nNOTICE.md\nprebase\n' | LC_ALL=C sort)"
if [ "$ACTUAL_MEMBERS" != "$EXPECTED_MEMBERS" ]; then
    echo "Unexpected archive members:" >&2
    echo "$ACTUAL_MEMBERS" >&2
    exit 1
fi
test -s "$PACKAGE_PATH"

echo "--> Computing SHA256 checksum..."
if command -v sha256sum >/dev/null 2>&1; then
    (cd "$DIST_DIR" && sha256sum "${PACKAGE_NAME}.tar.gz" > "${PACKAGE_NAME}.tar.gz.sha256")
elif command -v shasum >/dev/null 2>&1; then
    (cd "$DIST_DIR" && shasum -a 256 "${PACKAGE_NAME}.tar.gz" > "${PACKAGE_NAME}.tar.gz.sha256")
else
    echo "Error: neither sha256sum nor shasum is available to compute SHA256 checksum." >&2
    exit 1
fi

echo "--> Validating package & updating distribution manifest..."
python3 "$ROOT_DIR/scripts/generate_distribution.py" \
    --assets-dir "$DIST_DIR" \
    --out-dir "$DIST_DIR" \
    --manifest-name "release-manifest.local.json" \
    --version "$VERSION"

echo "==> Package created:"
echo "    Archive:  ${PACKAGE_PATH}"
echo "    Checksum: ${PACKAGE_PATH}.sha256"


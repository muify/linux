#!/usr/bin/env bash
# Install or update Muify for Linux from the latest public GitHub Release.
#
#   curl -fsSL https://raw.githubusercontent.com/muify/linux/main/install.sh | bash
#
# Options (environment variables):
#   MUIFY_VERSION=v1.0.0        Install a specific release tag (default: latest)
#   MUIFY_INSTALL_DIR=~/.local/bin   Where to put the `muify` executable
#   MUIFY_NO_DESKTOP=1          Skip the .desktop entry and icon
#
# The x86_64 AppImage is installed to ~/.local/bin/muify, with a desktop entry and the
# Muify icon under ~/.local/share. It never touches your library: Muify keeps its
# library in ~/.config/Muify, which this script does not modify.
set -euo pipefail

REPO="muify/linux"
VERSION="${MUIFY_VERSION:-latest}"
BIN_DIR="${MUIFY_INSTALL_DIR:-$HOME/.local/bin}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
APP_DIR="$DATA_HOME/applications"
ICON_DIR="$DATA_HOME/icons/hicolor/512x512/apps"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || die "curl is required. Install curl and run this command again."

case "$(uname -s)" in
  Linux) ;;
  *) die "This installer is for Linux only." ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH="x64" ;;
  *) die "Prebuilt AppImages are currently x86_64 only (found $(uname -m)). Build from source instead: https://github.com/${REPO}#build-test-and-package" ;;
esac

if [[ "$VERSION" == "latest" ]]; then
  API_URL="https://api.github.com/repos/${REPO}/releases/latest"
else
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/${VERSION}"
fi

say "Looking up Muify for Linux (${VERSION})…"
RELEASE_JSON="$(curl -fsSL --retry 4 --retry-all-errors --retry-delay 2 --connect-timeout 15 \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  -H "User-Agent: muify-install-script" \
  "$API_URL")" || die "Could not reach GitHub Releases at ${API_URL}."

TAG="$(printf '%s\n' "$RELEASE_JSON" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -1 | sed -E 's/.*"([^"]+)"$/\1/')"
[[ -n "$TAG" ]] || die "No published release tag was found."

# Only accept x86_64 AppImage assets from this repository's own release downloads.
ASSET_LIST="$(printf '%s\n' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+"' | sed -E 's/.*"([^"]+)"$/\1/' || true)"
ASSET_URL=""
while IFS= read -r candidate_url; do
  [[ -n "$candidate_url" ]] || continue
  case "$candidate_url" in
    "https://github.com/${REPO}/releases/download/"*) ;;
    *) continue ;;
  esac
  candidate_name="${candidate_url##*/}"
  lower_name="$(printf '%s' "$candidate_name" | tr '[:upper:]' '[:lower:]')"
  case "$lower_name" in
    *.appimage) ;;
    *) continue ;;
  esac
  case "$lower_name" in
    *arm*|*aarch64*|*armv7*) continue ;;
  esac
  ASSET_URL="$candidate_url"
  break
done <<< "$ASSET_LIST"
[[ -n "$ASSET_URL" ]] || die "Release ${TAG} has no x86_64 AppImage asset yet."

ASSET_NAME="$(basename "$ASSET_URL")"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/muify-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

say "Downloading ${ASSET_NAME} (${TAG})…"
curl -fL --retry 4 --retry-all-errors --retry-delay 2 --connect-timeout 15 --progress-bar -o "$TMP_DIR/$ASSET_NAME" "$ASSET_URL" \
  || die "Download failed."

CHECKSUM_URL="${ASSET_URL}.sha256"
say "Downloading checksum…"
curl -fsSL --retry 4 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o "$TMP_DIR/$ASSET_NAME.sha256" "$CHECKSUM_URL" 2>/dev/null \
  || die "The checksum file could not be downloaded; refusing to install an unverified update."
say "Verifying SHA-256 checksum…"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required to verify the download."
(cd "$TMP_DIR" && sha256sum -c "$ASSET_NAME.sha256" >/dev/null 2>&1) \
  || die "Checksum verification failed. The download was discarded."

mkdir -p "$BIN_DIR"
if [[ -w "$BIN_DIR" ]]; then
  install -m 755 "$TMP_DIR/$ASSET_NAME" "$BIN_DIR/muify"
else
  say "${BIN_DIR} is not writable; using sudo for the executable only."
  sudo install -m 755 "$TMP_DIR/$ASSET_NAME" "$BIN_DIR/muify"
fi
say "Installed ${TAG} to ${BIN_DIR}/muify"

if [[ "${MUIFY_NO_DESKTOP:-0}" != "1" ]]; then
  mkdir -p "$APP_DIR" "$ICON_DIR"
  ICON_URL="https://raw.githubusercontent.com/${REPO}/main/build/icons/muify-icon-512.png"
  if curl -fsSL --retry 4 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o "$ICON_DIR/muify.png" "$ICON_URL" 2>/dev/null; then
    # Quote the executable path per the Desktop Entry specification.
    EXEC_PATH="${BIN_DIR//\\/\\\\}"
    EXEC_PATH="${EXEC_PATH//\"/\\\"}"
    EXEC_PATH="${EXEC_PATH//\$/\\\$}"
    EXEC_PATH="${EXEC_PATH//\`/\\\`}"
    cat > "$APP_DIR/muify.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Muify
GenericName=Music Player
Comment=Play and organize your local music library
Exec="$EXEC_PATH/muify"
Icon=muify
Terminal=false
Categories=AudioVideo;Audio;Player;
Keywords=music;player;audio;local;offline;playlist;library;
StartupNotify=true
StartupWMClass=Muify
EOF
    update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
    gtk-update-icon-cache -q -t "$DATA_HOME/icons/hicolor" >/dev/null 2>&1 || true
    say "Added the Muify desktop entry and icon."
  else
    say "Warning: could not download the icon; skipping desktop entry."
  fi
fi

printf '\n'
say "Muify ${TAG} is installed."
case ":$PATH:" in
  *":$BIN_DIR:"*) say "Run it with: muify" ;;
  *) say "Add ${BIN_DIR} to your PATH, then run: muify"
     printf '    export PATH="%s:$PATH"\n' "$BIN_DIR" ;;
esac
say "Your library stays in ~/.config/Muify and is never modified by this installer or by updates."

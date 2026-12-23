#!/bin/sh
# Termimus installer for Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/termimus/termimus-ssh/main/install/install.sh | sh
#
# Options go after `sh -s --`, for example `| sh -s -- --version 0.10.0`.
# Running it again updates Termimus. Every download is checked against the
# SHA-256 digest GitHub publishes for the release file.
set -eu

REPO="termimus/termimus-ssh"
MIN_GLIBC_MINOR=35 # Linux builds are made on Ubuntu 22.04 (glibc 2.35)
VERSION="${TERMIMUS_VERSION:-latest}"
ACTION=install
FORCE_APPIMAGE=0
TMP=""

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'USAGE'
Install or update Termimus on Linux or macOS.

  --version X.Y.Z   install this release instead of the latest one
  --appimage        Linux: use the AppImage even if a .deb or .rpm fits
  --uninstall       remove Termimus (your saved data is kept)
  --help            show this help
USAGE
}

as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif have sudo; then
    sudo "$@"
  else
    die "this step needs root; install sudo, run as root, or use --appimage"
  fi
}

fetch() { # url output-file
  if have curl; then
    curl -fsSL --retry 2 -o "$2" "$1"
  elif have wget; then
    wget -qO "$2" "$1"
  else
    die "curl or wget is required"
  fi
}

load_release() { # writes "name digest url" lines to $TMP/assets
  have awk || die "awk is required"
  if [ "$VERSION" = latest ]; then
    path=latest
  else
    path="tags/v${VERSION#v}"
  fi
  fetch "https://api.github.com/repos/$REPO/releases/$path" "$TMP/release.json" ||
    die "could not read release '$VERSION' from GitHub (wrong version, no network, or API rate limit)"
  # One JSON field per line. Quotes inside string values are escaped, so text
  # in the release notes cannot match these patterns.
  tr ',{}' '[\n*]' <"$TMP/release.json" | awk '
    function value(s) { sub(/^[^:]*:[ \t]*"?/, "", s); sub(/"?[ \t\r]*$/, "", s); return s }
    /^[ \t]*"name"[ \t]*:/ { name = value($0); digest = "none" }
    /^[ \t]*"digest"[ \t]*:/ { digest = value($0) }
    /^[ \t]*"browser_download_url"[ \t]*:/ { print name, digest, value($0) }
  ' >"$TMP/assets"
  [ -s "$TMP/assets" ] || die "release '$VERSION' has no files"
}

find_asset() { # suffix; sets ASSET_NAME, ASSET_DIGEST, ASSET_URL
  line=$(awk -v s="$1" 'length($1) > length(s) && substr($1, length($1) - length(s) + 1) == s { print; exit }' "$TMP/assets")
  [ -n "$line" ] || return 1
  ASSET_NAME=${line%% *}
  line=${line#* }
  ASSET_DIGEST=${line%% *}
  ASSET_URL=${line#* }
}

download_asset() { # sets FILE
  case "$ASSET_NAME" in */*) die "unexpected file name in release: $ASSET_NAME" ;; esac
  FILE="$TMP/$ASSET_NAME"
  say "Downloading $ASSET_NAME"
  fetch "$ASSET_URL" "$FILE" || die "download failed: $ASSET_URL"
  if have sha256sum; then
    actual=$(sha256sum "$FILE")
  elif have shasum; then
    actual=$(shasum -a 256 "$FILE")
  else
    die "sha256sum or shasum is required to verify the download"
  fi
  [ "sha256:${actual%% *}" = "$ASSET_DIGEST" ] ||
    die "checksum mismatch for $ASSET_NAME, nothing was installed"
}

# --- Linux -------------------------------------------------------------------

appimage_paths() {
  if [ "$(id -u)" -eq 0 ]; then
    bin_dir=/usr/local/bin
    share_dir=/usr/local/share
  else
    bin_dir="$HOME/.local/bin"
    share_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
  fi
  app_bin="$bin_dir/termimus"
  app_desktop="$share_dir/applications/termimus-appimage.desktop"
  app_icon="$share_dir/icons/hicolor/128x128/apps/termimus-appimage.png"
}

# The .desktop file is only ever written by this script, so it marks the
# AppImage as ours to delete.
remove_appimage() {
  appimage_paths
  [ -f "$app_desktop" ] || return 1
  rm -f "$app_bin" "$app_desktop" "$app_icon"
}

check_linux() {
  [ ! -e /etc/NIXOS ] || die "NixOS is not supported by this script; run the AppImage with appimage-run"
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || die "Termimus needs glibc; musl distributions such as Alpine are not supported"
  glibc=${glibc#glibc }
  minor=${glibc#*.}
  minor=${minor%%.*}
  [ "${glibc%%.*}" -gt 2 ] || [ "$minor" -ge "$MIN_GLIBC_MINOR" ] ||
    die "Termimus needs glibc 2.$MIN_GLIBC_MINOR or newer, this system has $glibc (Ubuntu 22.04, Debian 12 and Fedora 36 or later work)"
}

install_deb() {
  download_asset
  chmod 755 "$TMP" # lets apt's sandbox user read the package
  as_root apt-get update || warn "apt-get update failed, trying with the current package lists"
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "$FILE"
}

install_rpm() {
  download_asset
  if have dnf; then
    as_root dnf install -y "$FILE"
  else
    as_root zypper --non-interactive install --allow-unsigned-rpm "$FILE"
  fi
}

install_appimage() {
  find_asset "_$appimage_arch.AppImage" || die "this release has no Linux build for $(uname -m)"
  download_asset
  appimage_paths
  chmod 755 "$FILE"
  mkdir -p "$bin_dir" "${app_desktop%/*}" "${app_icon%/*}"
  if (cd "$TMP" && "$FILE" --appimage-extract 'usr/share/icons/hicolor/128x128/apps/termimus.png' >/dev/null 2>&1) &&
    [ -f "$TMP/squashfs-root/usr/share/icons/hicolor/128x128/apps/termimus.png" ]; then
    cp "$TMP/squashfs-root/usr/share/icons/hicolor/128x128/apps/termimus.png" "$app_icon"
    chmod 644 "$app_icon"
  fi
  # Copy next to the target, then rename: a running Termimus keeps its old file.
  cp "$FILE" "$app_bin.new"
  mv -f "$app_bin.new" "$app_bin"
  cat >"$app_desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Termimus
Comment=Self-hosted SSH & Server Manager
Exec="$app_bin"
Icon=termimus-appimage
Terminal=false
Categories=Network;
StartupWMClass=termimus
DESKTOP
  say "Installed to $app_bin"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) say "Note: $bin_dir is not in your PATH; start Termimus from the app menu or by its full path." ;;
  esac
  have fusermount3 || have fusermount ||
    say "Note: AppImages need FUSE. If Termimus does not start, install your distribution's fuse3 package."
  say "Note: hardware security keys (FIDO2) also need your distribution's libfido2 package."
}

install_linux() {
  check_linux
  case "$(uname -m)" in
    x86_64 | amd64) deb_arch=amd64 rpm_arch=x86_64 appimage_arch=amd64 ;;
    aarch64 | arm64) deb_arch=arm64 rpm_arch=aarch64 appimage_arch=aarch64 ;;
    *) die "no Termimus build for $(uname -m)" ;;
  esac
  load_release

  # Image-based systems (Silverblue, Bazzite) cannot install packages directly.
  if [ "$FORCE_APPIMAGE" -eq 0 ] && [ ! -e /run/ostree-booted ]; then
    if have apt-get && have dpkg && find_asset "_$deb_arch.deb"; then
      install_deb || die "apt could not install Termimus; run again with --appimage to use the AppImage"
      remove_appimage || true
      return
    fi
    if { have dnf || have zypper; } && find_asset ".$rpm_arch.rpm"; then
      install_rpm || die "the .rpm could not be installed; run again with --appimage to use the AppImage"
      remove_appimage || true
      return
    fi
  fi
  install_appimage
}

uninstall_linux() {
  removed=0
  if have dpkg-query && dpkg-query -W -f '${Status}' termimus 2>/dev/null | grep -q 'ok installed'; then
    as_root apt-get remove -y termimus
    removed=1
  elif have rpm && rpm -q termimus >/dev/null 2>&1; then
    if have dnf; then
      as_root dnf remove -y termimus
    else
      as_root zypper --non-interactive remove termimus
    fi
    removed=1
  fi
  if remove_appimage; then removed=1; fi
  [ "$removed" -eq 1 ] || die "Termimus is not installed"
}

# --- macOS -------------------------------------------------------------------

mac_app_dir() {
  if [ -w /Applications ]; then
    app_dir=/Applications
  else
    app_dir="$HOME/Applications"
  fi
}

install_macos() {
  load_release
  find_asset "_universal.app.tar.gz" || die "this release has no macOS build"
  download_asset
  tar -xzf "$FILE" -C "$TMP"
  [ -d "$TMP/Termimus.app" ] || die "unexpected contents in $ASSET_NAME"
  mac_app_dir
  mkdir -p "$app_dir"
  app="$app_dir/Termimus.app"
  if [ -e "$app" ]; then mv "$app" "$TMP/previous.app"; fi
  if ! mv "$TMP/Termimus.app" "$app"; then
    rm -rf "$app"
    if [ -e "$TMP/previous.app" ]; then mv "$TMP/previous.app" "$app"; fi
    die "could not write to $app_dir"
  fi
  say "Installed to $app"
}

uninstall_macos() {
  mac_app_dir
  [ -d "$app_dir/Termimus.app" ] || die "Termimus is not installed in $app_dir"
  rm -rf "$app_dir/Termimus.app"
}

# Called on the last line, so a partly downloaded script does nothing.
main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        [ $# -ge 2 ] || die "--version needs a value"
        VERSION=$2
        shift
        ;;
      --appimage) FORCE_APPIMAGE=1 ;;
      --uninstall) ACTION=uninstall ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
  done

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) die "this script supports Linux and macOS; on Windows use install.ps1" ;;
  esac

  if [ "$ACTION" = uninstall ]; then
    "uninstall_$os"
    say "Termimus was removed. Your saved data was kept."
    return
  fi

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  "install_$os"
  say "Done. If Termimus was open, restart it to use this version."
}

main "$@"

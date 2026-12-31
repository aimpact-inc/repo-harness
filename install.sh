#!/usr/bin/env sh
set -eu
die() { printf 'Repo Harness Desktop: %s\n' "$*" >&2; exit 1; }

version=${REPO_HARNESS_VERSION:-latest}
release=https://github.com/aimpact-inc/repo-harness/releases
case "$version" in
  latest) url="$release/latest/download" ;;
  *) printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "Expected a release version such as 0.46.0"
     url="$release/download/v$version" ;;
esac
case "$(uname -s)" in
  Darwin)
    os=macos
    name="Repo Harness.app"
    parent=/Applications
    if [ ! -w "$parent" ] && [ ! -e "$parent/$name" ]; then parent="$HOME/Applications"; fi
    runtime="$name/Contents/Resources/rh" ;;
  Linux)
    os=linux
    name="Repo Harness"
    parent="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    runtime="$name/rh" ;;
  *) die "Use a macOS or Linux host, or run install.ps1 on Windows" ;;
esac
parent=${REPO_HARNESS_DESKTOP_DIR:-$parent}
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) arch=none ;;
esac
cli="The CLI alone, for a host without Desktop: bun add -g repo-harness && rh install"
# These hosts have the CLI only.
case "$os-$arch" in
  linux-arm64|*-none) die "No Desktop archive for $(uname -sm). $cli" ;;
esac
asset="repo-harness-desktop-$os-$arch.tar.gz"
if [ "${REPO_HARNESS_DRY_RUN:-0}" = 1 ]; then
  printf 'DRY RUN: %s/%s -> %s/%s\n' "$url" "$asset" "$parent" "$name"
  exit 0
fi

# One release for all downloads, also when a new one appears between them.
if [ "$version" = latest ]; then
  url=$(curl --proto '=https' --proto-redir '=https' -fsSLI -o /dev/null -w '%{url_effective}' "$release/latest") ||
    die "Cannot find the latest release. Nothing was installed. Run this installer again."
  version=${url##*/v}
  printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "Cannot read a release version from $url. Nothing was installed."
  url="$release/download/v$version"
fi

# mktemp makes a directory that only this user can read. The app itself keeps the modes of the archive.
work=$(mktemp -d "${TMPDIR:-/tmp}/rh-desktop.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
for item in "$asset.sha256" "$asset"; do
  curl --proto '=https' --proto-redir '=https' -fsSL "$url/$item" -o "$work/$item" ||
    die "Cannot download $item of release $version. Nothing was installed. Run this installer again. Releases before 0.46.0 have no Desktop archive. $cli"
done
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum "$work/$asset")
else
  actual=$(shasum -a 256 "$work/$asset")
fi
[ "${actual%% *}" = "$(cat "$work/$asset.sha256")" ] || die "Desktop archive checksum mismatch"
tar -xzf "$work/$asset" -C "$work"
if [ "$os" = macos ]; then
  /usr/bin/codesign --verify --deep --strict "$work/$name"
fi
"$work/$runtime/bin/bun" --no-install --no-env-file "$work/$runtime/desktop/install-host.mjs" "$parent/$name" "$version"

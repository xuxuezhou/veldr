#!/usr/bin/env bash
# Builds and tests the native helpers of this repository (native/README.md).
#
#   native/build.sh release [helper...]   every platform of each helper (all
#                                         helpers without arguments) into
#                                         ${NATIVE_OUT:-dist/native}, and its
#                                         SHA256SUMS
#   native/build.sh host <helper> <out>   one helper for this host, with
#                                         ${CC:-cc} for C (tests)
#   native/build.sh test                  formatting, vet and the tests
#   native/build.sh --print-matrix        "<helper> <platform> <file>" lines
#
# zig and go are the pinned ones of scripts/toolchains.env, from PATH or
# fetched by scripts/toolchain.sh. Outputs carry no product name: the hub's
# build and the desktop packaging name them.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
out=${NATIVE_OUT:-$root/dist/native}

HELPERS=(pty-holder quic rtc gui-helper gpupick)

# platform:zig target (pty-holder)
PTY_TARGETS=(
  darwin-arm64:aarch64-macos
  darwin-amd64:x86_64-macos
  linux-amd64:x86_64-linux-gnu.2.17
  linux-arm64:aarch64-linux-gnu.2.17
  linux-amd64-musl:x86_64-linux-musl
  linux-arm64-musl:aarch64-linux-musl
)
GO_TARGETS=(darwin-arm64 darwin-amd64 linux-amd64 linux-arm64 windows-amd64)
LINUX_TARGETS=(linux-amd64 linux-arm64)

file_of() { # helper platform
  case "$1" in
    pty-holder) echo "pty-holder-$2" ;;
    quic | rtc) [[ "$2" == windows-* ]] && echo "$1-$2.exe" || echo "$1-$2" ;;
    gui-helper) echo "gui-helper-$2" ;;
    gpupick) echo "gpupick-$2.so" ;;
  esac
}

platforms_of() {
  case "$1" in
    pty-holder) for t in "${PTY_TARGETS[@]}"; do echo "${t%%:*}"; done ;;
    quic | rtc) printf '%s\n' "${GO_TARGETS[@]}" ;;
    gui-helper | gpupick) printf '%s\n' "${LINUX_TARGETS[@]}" ;;
    *) echo "native/build.sh: unknown helper $1" >&2; exit 2 ;;
  esac
}

print_matrix() {
  for h in "${HELPERS[@]}"; do
    while read -r p; do echo "$h $p $(file_of "$h" "$p")"; done < <(platforms_of "$h")
  done
}

toolchains_dir() { echo "${NATIVE_TOOLCHAINS:-$root/.toolchains}"; }

use_zig() {
  local bin
  bin=$("$here/scripts/toolchain.sh" zig)
  export PATH="$bin:$PATH"
  export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$(toolchains_dir)/zig-cache}"
  export ZIG_LOCAL_CACHE_DIR="${ZIG_LOCAL_CACHE_DIR:-$(toolchains_dir)/zig-cache}"
}

use_go() {
  local bin
  bin=$("$here/scripts/toolchain.sh" go)
  export PATH="$bin:$PATH"
  export GOTOOLCHAIN=local
  export GOFLAGS="-mod=readonly -trimpath -buildvcs=false -modcacherw"
  local tc
  tc=$(toolchains_dir)
  export GOMODCACHE="${GOMODCACHE:-$tc/go-mod}"
  export GOCACHE="${GOCACHE:-$tc/go-build}"
}

CFLAGS=(-std=c11 -O2 -Wall -Wextra -Werror)

build_pty_holder() { # platform zig-target dest
  # Stripped on every platform: symbol tables name the build's cache paths.
  local extra=()
  case "$1" in
    linux-*-musl) extra=(-Os -s -static) ;;
    linux-*) extra=(-s -lutil) ;;
    darwin-*) extra=(-s) ;;
  esac
  zig cc -target "$2" "${CFLAGS[@]}" "${extra[@]}" -o "$3" "$here/pty-holder/pty-holder.c"
}

build_go() { # helper platform dest
  local goos=${2%-*} goarch=${2#*-} pkg
  case "$1" in
    quic) pkg=./quic/cmd/quic-helper ;;
    rtc) pkg=./rtc/cmd/rtc-transport ;;
  esac
  (cd "$here" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -ldflags="-s -w -buildid=" -o "$3" "$pkg")
}

build_gui_helper() { # destdir
  local prefix
  prefix=$(mktemp -d)
  (cd "$here/gui-helper" && zig build --prefix "$prefix" --cache-dir "$ZIG_LOCAL_CACHE_DIR/gui-helper")
  for p in "${LINUX_TARGETS[@]}"; do
    install -m 0755 "$prefix/bin/gui-helper-$p" "$1/gui-helper-$p"
  done
  rm -rf "$prefix"
}

build_gpupick() { # platform dest
  local arch
  case "$1" in
    linux-amd64) arch=x86_64 ;;
    linux-arm64) arch=aarch64 ;;
  esac
  zig cc -target "$arch-linux-gnu.2.17" -shared -fPIC -O2 -s -Wall -Wextra -Werror -o "$2" "$here/gpupick/gpupick.c" -ldl
  chmod 0644 "$2"
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# Rewrites SHA256SUMS: the lines of the helpers just built, kept for others.
write_sums() {
  local sums="$out/SHA256SUMS" tmp
  tmp=$(mktemp)
  [[ -f "$sums" ]] && cp "$sums" "$tmp"
  for h in "$@"; do
    while read -r p; do
      local f
      f=$(file_of "$h" "$p")
      grep -v "  $f\$" "$tmp" > "$tmp.n" || true
      mv "$tmp.n" "$tmp"
      echo "$(sha256 "$out/$f")  $f" >> "$tmp"
    done < <(platforms_of "$h")
  done
  LC_ALL=C sort -k2 "$tmp" > "$sums"
  rm -f "$tmp"
}

release() {
  local helpers=("$@")
  [[ ${#helpers[@]} -eq 0 ]] && helpers=("${HELPERS[@]}")
  mkdir -p "$out"
  local need_zig=0 need_go=0
  for h in "${helpers[@]}"; do
    platforms_of "$h" > /dev/null
    case "$h" in quic | rtc) need_go=1 ;; *) need_zig=1 ;; esac
  done
  ((need_zig)) && use_zig
  ((need_go)) && use_go
  for h in "${helpers[@]}"; do
    echo "==> $h" >&2
    case "$h" in
      pty-holder)
        for t in "${PTY_TARGETS[@]}"; do
          build_pty_holder "${t%%:*}" "${t#*:}" "$out/$(file_of pty-holder "${t%%:*}")"
          chmod 0755 "$out/$(file_of pty-holder "${t%%:*}")"
        done
        ;;
      quic | rtc)
        for p in "${GO_TARGETS[@]}"; do build_go "$h" "$p" "$out/$(file_of "$h" "$p")"; done
        ;;
      gui-helper) build_gui_helper "$out" ;;
      gpupick) for p in "${LINUX_TARGETS[@]}"; do build_gpupick "$p" "$out/$(file_of gpupick "$p")"; done ;;
    esac
  done
  write_sums "${helpers[@]}"
  echo "==> $out/SHA256SUMS" >&2
}

host() { # helper out
  local h=${1:?usage: native/build.sh host <helper> <out>} dest=${2:?usage: native/build.sh host <helper> <out>}
  mkdir -p "$(dirname "$dest")"
  case "$h" in
    pty-holder)
      local ld=()
      [[ "$(uname -s)" == Linux ]] && ld=(-lutil)
      "${CC:-cc}" "${CFLAGS[@]}" -o "$dest" "$here/pty-holder/pty-holder.c" ${ld[@]+"${ld[@]}"}
      chmod 0755 "$dest"
      ;;
    quic | rtc)
      use_go
      local os arch
      os=$(go env GOOS)
      arch=$(go env GOARCH)
      build_go "$h" "$os-$arch" "$dest"
      ;;
    *) echo "native/build.sh: $h has no host build; use release" >&2; exit 2 ;;
  esac
}

run_tests() {
  use_go
  use_zig
  echo "==> gofmt" >&2
  local unformatted
  unformatted=$(cd "$here" && gofmt -l quic rtc)
  if [[ -n "$unformatted" ]]; then echo "gofmt: $unformatted" >&2; exit 1; fi
  echo "==> go vet" >&2
  (cd "$here" && go vet ./...)
  echo "==> go test -race" >&2
  (cd "$here" && CGO_ENABLED=1 go test -race ./...)
  echo "==> zig fmt --check" >&2
  (cd "$here/gui-helper" && zig fmt --check build.zig src)
  if [[ "$(uname -s)" == Linux ]]; then
    echo "==> zig build test (gui-helper)" >&2
    (cd "$here/gui-helper" && zig build test --cache-dir "$ZIG_LOCAL_CACHE_DIR/gui-helper")
  else
    echo "==> zig build test (gui-helper): skipped, its tests run on Linux" >&2
  fi
  echo "==> pty-holder with ${CC:-cc} and zig cc" >&2
  local tmp
  tmp=$(mktemp -d)
  host pty-holder "$tmp/pty-holder-cc"
  for t in "${PTY_TARGETS[@]}"; do build_pty_holder "${t%%:*}" "${t#*:}" "$tmp/pty-holder-${t%%:*}"; done
  echo "==> gpupick with zig cc" >&2
  for p in "${LINUX_TARGETS[@]}"; do build_gpupick "$p" "$tmp/gpupick-$p.so"; done
  rm -rf "$tmp"
}

cmd=${1:-}
[[ $# -gt 0 ]] && shift
case "$cmd" in
  release) release "$@" ;;
  host) host "$@" ;;
  test) run_tests ;;
  --print-matrix) print_matrix ;;
  *)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    [[ "$cmd" == -h || "$cmd" == --help ]] && exit 0 || exit 2
    ;;
esac

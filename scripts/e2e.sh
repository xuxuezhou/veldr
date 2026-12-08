#!/usr/bin/env bash
# End-to-end tests (make e2e): builds the web UI, the hub of this platform
# (backend/, bun backend/scripts/build.ts: one executable that is the hub
# and the machine side of its platform) with the pinned herdr-core of this
# platform embedded (bun backend/scripts/fetch-hc.ts), the Mobile PWA's
# static build and the fake coding agents (e2e/fakes, compiled by Bun) into
# dist/e2e, then runs the
# Playwright suite in e2e/ against isolated instances. Arguments go to
# Playwright (a file, -g <title>, --headed, --repeat-each 3).
#
# With Docker, the SSH machine tests (e2e/tests/ssh.spec.ts) also get the
# machine builds of Docker's Linux, glibc's and musl's (the SSH machine is
# Alpine), the fake agent and the X program of the program windows
# (e2e/fakes/xclient.ts) built for it, and the sshd image (e2e/sshd);
# without it they skip, unless E2E_REQUIRE_DOCKER=1 (CI), which fails
# instead.
#
# The machine builds go into machines/ with their SHA256SUMS, which the
# hubs take as --agent-dir (a build of no release: nothing is
# downloaded); hub is this host's. They are built again as another, newer
# version into machines-newer/ (hub-newer), which takes the nodes over
# from the first (tests/nodes.spec.ts).
#
#   SKIP_WEB=1 scripts/e2e.sh       # reuse web/dist
#   SKIP_BUILD=1 scripts/e2e.sh     # reuse dist/e2e
#   E2E_DIR=dist/e2e-b scripts/e2e.sh  # build into another directory
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
# shellcheck source=scripts/load-env.sh
source "$ROOT/scripts/load-env.sh"
load_repo_dotenv "$ROOT"

SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
OUT=${E2E_DIR:-dist/e2e}
[[ "$OUT" == /* ]] || OUT="$PWD/$OUT"
# The harness finds the builds there (e2e/harness/paths.ts).
export E2E_DIR="$OUT"

# This host's platform, as the builds name it.
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "no end-to-end tests on $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "no build for $(uname -m)" >&2; exit 1 ;;
esac

# Docker's architecture, empty without a Docker daemon.
darch=""
if command -v docker >/dev/null 2>&1 && darch=$(docker info --format '{{.Architecture}}' 2>/dev/null); then
  case "$darch" in
    x86_64 | amd64) darch=amd64 ;;
    aarch64 | arm64) darch=arm64 ;;
    *) echo "Docker on $darch: no machine build for it" >&2; darch="" ;;
  esac
else
  darch=""
fi
if [[ -z "$darch" && -n "${E2E_REQUIRE_DOCKER:-}" ]]; then
  echo "E2E_REQUIRE_DOCKER is set but Docker is not available" >&2
  exit 1
fi

# Bun's compile target of a build key (empty: this host's).
target_of() {
  case "$1" in
    "$os-$arch") echo "" ;;
    linux-amd64) echo bun-linux-x64-baseline ;;
    linux-arm64) echo bun-linux-arm64 ;;
    linux-amd64-musl) echo bun-linux-x64-musl-baseline ;;
    linux-arm64-musl) echo bun-linux-arm64-musl ;;
  esac
}

# Compiles a fake (e2e/fakes/<name>.ts) into one executable for a build
# key. The compile runs in a directory of its own: Bun leaves a
# .<hash>.bun-build copy of the executable in its working directory.
fake() {
  local name=$1 out=$2 t tmp
  t=$(target_of "$3")
  tmp=$(mktemp -d)
  if ! (cd "$tmp" && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${t:+"--target=$t"} \
    "$ROOT/e2e/fakes/$name.ts" --outfile "$out" >/dev/null); then
    rm -rf "$tmp"
    return 1
  fi
  rm -rf "$tmp"
}

if [[ -z "${SKIP_BUILD:-}" ]]; then
  echo "==> native submodules (vt, encoder)"
  bun backend/scripts/fetch-deps.ts
  if [[ -z "${SKIP_NATIVE:-}" ]]; then
    echo "==> native helpers (native/build.sh)"
    native/build.sh release
  fi
  if [[ -z "${SKIP_WEB:-}" ]]; then
    echo "==> web"
    (cd web && pnpm install --frozen-lockfile >/dev/null && pnpm run build >/dev/null)
  fi
  # The Mobile PWA as it is deployed (its static build), which the
  # screenshot generator serves to a phone-sized window.
  echo "==> mobile PWA"
  (cd mobile && pnpm install --frozen-lockfile >/dev/null && pnpm run build >/dev/null)
  rm -rf "$OUT/mobile" && mkdir -p "$OUT" && cp -R mobile/dist "$OUT/mobile"
  platforms="$os/$arch"
  [[ -n "$darch" && "linux/$darch" != "$platforms" ]] && platforms="$platforms linux/$darch"
  echo "==> herdr-core for $platforms"
  rm -rf "$OUT/hc" && mkdir -p "$OUT/hc"
  # shellcheck disable=SC2086
  bun backend/scripts/fetch-hc.ts --out "$OUT/hc" $platforms
  echo "==> fake agents"
  rm -rf "$OUT/fakebin" "$OUT"/linux-*
  mkdir -p "$OUT/fakebin"
  fake acp "$OUT/fakebin/kimi" "$os-$arch"
  fake codex "$OUT/fakebin/codex" "$os-$arch"
  fake claude "$OUT/fakebin/claude" "$os-$arch"
  if [[ -n "$darch" ]]; then
    # The SSH machine's (Alpine: musl), which the harness copies into its
    # container.
    echo "==> fake agent and X program for linux/$darch"
    mkdir -p "$OUT/linux-$darch"
    fake acp "$OUT/linux-$darch/kimi" "linux-$darch-musl"
    fake xclient "$OUT/linux-$darch/e2e-xclient" "linux-$darch-musl"
    fake http "$OUT/linux-$darch/e2e-http" "linux-$darch-musl"
  fi
  echo "==> machine builds"
  (cd backend && pnpm install --frozen-lockfile >/dev/null)
  common=(--hc "$OUT/hc" --encoder dist/deps/encoder --native dist/native)
  # The bridge extension when a build staged it (scripts/build.sh).
  [[ -d dist/payload/ext ]] && common+=(--ext dist/payload/ext)
  # This host's, and Docker's Linux, glibc's and musl's; again as the newer
  # version, whose node the newer hub runs.
  keys="$os-$arch"
  [[ -n "$darch" && "linux-$darch" != "$keys" ]] && keys="$keys linux-$darch"
  [[ -n "$darch" ]] && keys="$keys linux-$darch-musl"
  rm -rf "$OUT/machines" "$OUT/machines-newer" "$OUT/payload"
  for v in dev dev-e2e-newer; do
    dir="$OUT/machines"
    [[ "$v" == dev ]] || dir="$OUT/machines-newer"
    mkdir -p "$dir"
    for k in $keys; do
      t=$(target_of "$k")
      extra=()
      [[ -n "$t" ]] && extra+=(--target "$t")
      bun backend/scripts/build.ts --out "$dir/${SLUG}-$k" --version "$v" "${common[@]}" ${extra[@]+"${extra[@]}"} >/dev/null
    done
    # The manifest of this "release": the executables as an archive would
    # hold them.
    (cd "$dir" && for k in $keys; do
      printf '%s  %s\n' "$( { sha256sum "${SLUG}-$k" 2>/dev/null || shasum -a 256 "${SLUG}-$k"; } | cut -d' ' -f1)" "${SLUG}-$k/${SLUG}"
    done > SHA256SUMS)
  done
  cp "$OUT/machines/${SLUG}-$os-$arch" "$OUT/hub"
  cp "$OUT/machines-newer/${SLUG}-$os-$arch" "$OUT/hub-newer"
  # The desktop app's smoke test (tests/desktop.spec.ts) runs it unpackaged
  # spawning $OUT/hub (`<slug> desktop`) with $OUT/machines; it skips where
  # the desktop's packages are not installed.
  if [[ -d desktop/node_modules/electron ]]; then
    echo "==> desktop app"
    pnpm -C desktop build >/dev/null
  fi
fi

if [[ -n "$darch" ]]; then
  # Cached by Docker: rebuilt only when e2e/sshd changes.
  echo "==> sshd image"
  docker build -q --label "${SLUG}.e2e=1" -t "${SLUG}-e2e-sshd" e2e/sshd >/dev/null
fi

pnpm -C e2e install --frozen-lockfile >/dev/null

# On Linux, start an isolated ephemeral D-Bus session + unlocked Secret Service
# (gnome-keyring-daemon) in a private temp dir so Electron's safeStorage works
# without touching any user keyring or weakening production fail-closed checks.
E2E_KR_DIR=""
E2E_DBUS_PID=""
E2E_KR_PID=""
cleanup_keyring() {
  [[ -n "$E2E_KR_PID" ]] && kill "$E2E_KR_PID" 2>/dev/null || true
  [[ -n "$E2E_DBUS_PID" ]] && kill "$E2E_DBUS_PID" 2>/dev/null || true
  [[ -n "$E2E_KR_PID" ]] && wait "$E2E_KR_PID" 2>/dev/null || true
  [[ -n "$E2E_DBUS_PID" ]] && wait "$E2E_DBUS_PID" 2>/dev/null || true
  [[ -n "$E2E_KR_DIR" ]] && rm -rf "$E2E_KR_DIR" || true
}
if [[ "$os" == linux && -z "${E2E_DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
  if command -v dbus-daemon >/dev/null 2>&1 && command -v gnome-keyring-daemon >/dev/null 2>&1; then
    trap cleanup_keyring EXIT
    E2E_KR_DIR=$(mktemp -d "/tmp/${SLUG}-e2e-kr-XXXXXX")
    mkdir -p "$E2E_KR_DIR/run" "$E2E_KR_DIR/data" "$E2E_KR_DIR/config" "$E2E_KR_DIR/cache"
    chmod 700 "$E2E_KR_DIR" "$E2E_KR_DIR/run"
    dbus_sock="$E2E_KR_DIR/run/bus"
    dbus-daemon --session --address="unix:path=$dbus_sock" --nofork --nopidfile >/dev/null 2>&1 &
    E2E_DBUS_PID=$!
    for _ in $(seq 1 100); do
      [[ -S "$dbus_sock" ]] && break
      sleep 0.05
    done
    if [[ -S "$dbus_sock" ]]; then
      export E2E_DBUS_SESSION_BUS_ADDRESS="unix:path=$dbus_sock"
      env -i \
        HOME="$E2E_KR_DIR" \
        XDG_DATA_HOME="$E2E_KR_DIR/data" \
        XDG_CONFIG_HOME="$E2E_KR_DIR/config" \
        XDG_CACHE_HOME="$E2E_KR_DIR/cache" \
        XDG_RUNTIME_DIR="$E2E_KR_DIR/run" \
        DBUS_SESSION_BUS_ADDRESS="$E2E_DBUS_SESSION_BUS_ADDRESS" \
        PATH="/usr/bin:/bin" \
        gnome-keyring-daemon --unlock --foreground --components=secrets <<<"" >/dev/null 2>&1 &
      E2E_KR_PID=$!
      for _ in $(seq 1 100); do
        if [[ -S "$E2E_KR_DIR/run/keyring/control" ]]; then
          if ! command -v dbus-send >/dev/null 2>&1 \
            || DBUS_SESSION_BUS_ADDRESS="$E2E_DBUS_SESSION_BUS_ADDRESS" dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets 2>/dev/null | grep -q 'boolean true'; then
            break
          fi
        fi
        sleep 0.05
      done
    fi
  else
    echo "note: dbus-daemon or gnome-keyring-daemon not found; Electron safeStorage may be unavailable on Linux" >&2
  fi
fi

if [[ "$os" == linux && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  if command -v xvfb-run >/dev/null 2>&1; then
    echo "==> headless Linux: wrapping Playwright in xvfb-run"
    xvfb-run -a -s "-screen 0 2200x1300x24" pnpm -C e2e exec playwright test "$@"
    exit $?
  fi
  echo "note: no DISPLAY/WAYLAND_DISPLAY and no xvfb-run; desktop Electron tests will skip" >&2
fi
pnpm -C e2e exec playwright test "$@"

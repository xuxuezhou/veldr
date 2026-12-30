#!/usr/bin/env bash
# Stage 1: Builds the complete headless Bun executables (hub + machine side)
# for every supported platform and packages them into dist/release/ with
# SHA256SUMS.
#
# Stages the pinned terminal module and video encoder (via
# backend/scripts/fetch-deps.ts) and herdr-core (via
# backend/scripts/fetch-hc.ts), builds the helpers of native/
# (native/build.sh; SKIP_NATIVE=1 takes dist/native as it is, still checked
# against its SHA256SUMS), builds the web UI and the VS Code bridge
# extension, compiles full-featured Bun binaries with every payload
# embedded (including both Linux video encoders in every hub binary), and
# packages dist/release/<slug>-<platform>.tar.gz + dist/release/SHA256SUMS.
#
#   scripts/build.sh                       # all 6 POSIX platforms (+ windows/amd64 on Windows or WITH_WINDOWS=1)
#   TARGETS="darwin/arm64" scripts/build.sh
#   SKIP_WEB=1 scripts/build.sh            # reuse renderer/dist
set -euo pipefail
cd "$(dirname "$0")/.."

source scripts/version.sh
SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
HC_PLATFORMS=${HC_PLATFORMS:-$(bun backend/scripts/targets.ts --hc)}
DEFAULT_TARGETS=$(bun backend/scripts/targets.ts --machines)
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) DEFAULT_TARGETS="$DEFAULT_TARGETS windows/amd64" ;;
esac
if [[ "${WITH_WINDOWS:-}" == 1 && " $DEFAULT_TARGETS " != *" windows/amd64 "* ]]; then
  DEFAULT_TARGETS="$DEFAULT_TARGETS windows/amd64"
fi
TARGETS=${TARGETS:-"$DEFAULT_TARGETS"}
PAYLOAD=dist/payload
RELEASE_URL=${RELEASE_URL:-}

# shellcheck disable=SC2086
bun backend/scripts/targets.ts --check $TARGETS

echo "==> terminal module and encoder"
bun backend/scripts/fetch-deps.ts
if [[ -z "${SKIP_NATIVE:-}" ]]; then
  echo "==> native helpers (native/build.sh)"
  native/build.sh release
fi

if [[ -z "${SKIP_WEB:-}" ]]; then
  echo "==> renderer"
  bash scripts/install-client-packages.sh >/dev/null
  (cd renderer && pnpm install --frozen-lockfile >/dev/null && pnpm run build >/dev/null)
fi

bridge_dir=plugins/vscode/bridge
mkdir -p "$PAYLOAD/ext"
if [[ -z "${SKIP_EXT:-}" && -d "$bridge_dir" ]]; then
  echo "==> vscode bridge extension"
  # Fixed timestamps keep the VSIX (and so the hub binary) reproducible.
  (cd "$bridge_dir" && pnpm install --frozen-lockfile >/dev/null && pnpm run build >/dev/null &&
    find . -path ./node_modules -prune -o -type f -exec touch -h -t 198001010000 {} + &&
    pnpm exec vsce package --no-dependencies --allow-missing-repository -o "${SLUG}-bridge.vsix" >/dev/null)
  bun backend/scripts/zipnorm.ts "$bridge_dir/${SLUG}-bridge.vsix"
  cp "$bridge_dir/${SLUG}-bridge.vsix" "$PAYLOAD/ext/"
fi

echo "==> herdr-core for the executables"
# A partial build must never inherit digests from a previous staging directory.
hc_dir=$(mktemp -d)
trap 'rm -rf "$hc_dir"' EXIT
# shellcheck disable=SC2086
bun backend/scripts/fetch-hc.ts --out "$hc_dir" $HC_PLATFORMS

echo "==> ${SLUG} (${TARGETS})"
(cd backend && pnpm install --frozen-lockfile >/dev/null)
plugins_out=(--plugins-out dist/plugins)
plugin_key=()
if [[ -n "${PLUGIN_SIGNING_KEY:-}" ]]; then
  plugin_key=(--plugin-key "$PLUGIN_SIGNING_KEY")
fi
for p in $TARGETS; do
  os=${p%/*}; arch=${p#*/}
  exe=
  [[ $os == windows ]] && exe=.exe
  out=dist/${SLUG}-$os-$arch$exe
  target=$(bun backend/scripts/targets.ts "$os-$arch")
  bun backend/scripts/build.ts --out "$out" --target "$target" --version "$VERSION" \
    --hc "$hc_dir" --release-url "$RELEASE_URL" --ext "$PAYLOAD/ext" \
    --encoder dist/deps/encoder --native dist/native \
    ${plugin_key[@]+"${plugin_key[@]}"} ${plugins_out[@]+"${plugins_out[@]}"} >/dev/null
  plugins_out=()
  echo "    $out $(du -h "$out" | cut -f1)"
done

echo "==> release packages"
TARGETS="$TARGETS" scripts/package.sh

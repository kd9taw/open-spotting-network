#!/usr/bin/env bash
# Builds crates/osn-replay as the WebAssembly module the server loads (decision 212): the
# Companion's own call rules, compiled for wasm32-unknown-unknown with plain exports and no
# extra tool. Needs `rustup target add wasm32-unknown-unknown`.
#
#   tools/build-replay-wasm.sh [OUT]   default OUT: build/osn-replay.wasm (ignored by git)
#
# Then `node crates/osn-replay/check-wasm.mjs OUT` holds it to the native build's output.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/build/osn-replay.wasm}"
target="${CARGO_TARGET_DIR:-$root/target}"
# Small and self-contained, without changing the workspace's own release profile.
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
  CARGO_PROFILE_RELEASE_PANIC=abort CARGO_PROFILE_RELEASE_STRIP=true
cargo build --manifest-path "$root/Cargo.toml" -p osn-replay --lib --release --locked --target wasm32-unknown-unknown
mkdir -p "$(dirname "$out")"
cp "$target/wasm32-unknown-unknown/release/osn_replay.wasm" "$out"
echo "$out: $(wc -c < "$out") bytes"

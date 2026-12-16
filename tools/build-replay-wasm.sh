#!/usr/bin/env bash
# Builds crates/osn-replay as the WebAssembly module the server loads (decision 212): the
# Companion's own call rules, compiled for wasm32-unknown-unknown with plain exports and no
# extra tool. Needs `rustup target add wasm32-unknown-unknown`.
#
#   tools/build-replay-wasm.sh [OUT]   default OUT: build/osn-replay.wasm (ignored by git)
#
# Then `node crates/osn-replay/check-wasm.mjs OUT` holds it to the native build's output.
#
# The same bytes from any machine and folder: built by the toolchain CI tests it with (a test
# holds this to .github/workflows/ci.yml), with every local path in it (this folder, the build
# folder, cargo's and rustup's homes) written as a fixed one, so no path of the machine that
# built it ships with it.
set -euo pipefail
toolchain=1.92
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/build/osn-replay.wasm}"
target="${CARGO_TARGET_DIR:-$root/target}"
export RUSTUP_TOOLCHAIN="$toolchain"
case "$(rustc --version 2>&1)" in
  "rustc $toolchain."*) ;;
  *) echo "build-replay-wasm: needs Rust $toolchain: rustup toolchain install $toolchain --target wasm32-unknown-unknown" >&2; exit 1 ;;
esac
# The last that matches wins: the home folder first, the more particular after it.
remap=("$HOME=~" "${CARGO_HOME:-$HOME/.cargo}=/cargo" "${RUSTUP_HOME:-$HOME/.rustup}=/rustup" "$target=/target" "$root=/osn")
flags=()
for r in "${remap[@]}"; do flags+=("--remap-path-prefix=$r"); done
# Separated by 0x1f, so a path with a space stays one flag; set here, so no RUSTFLAGS of the
# machine's changes the module.
CARGO_ENCODED_RUSTFLAGS="$(IFS=$'\x1f'; echo "${flags[*]}")"
export CARGO_ENCODED_RUSTFLAGS
# Small and self-contained, without changing the workspace's own release profile.
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
  CARGO_PROFILE_RELEASE_PANIC=abort CARGO_PROFILE_RELEASE_STRIP=true
cargo build --manifest-path "$root/Cargo.toml" -p osn-replay --lib --release --locked --target wasm32-unknown-unknown
mkdir -p "$(dirname "$out")"
cp "$target/wasm32-unknown-unknown/release/osn_replay.wasm" "$out"
echo "$out: $(wc -c < "$out") bytes"

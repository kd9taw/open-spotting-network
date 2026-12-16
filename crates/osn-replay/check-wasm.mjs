// Holds the WebAssembly build of osn-replay to the native build (decision 212): every case in
// tests/fixtures/calls.json, which the native tests check, must come out of the .wasm byte for
// byte from tests/fixtures/parts.jsonl. Also checks that unreadable input is an error.
//
//   node crates/osn-replay/check-wasm.mjs build/osn-replay.wasm
import { readFileSync } from "node:fs";

const [wasmPath] = process.argv.slice(2);
if (!wasmPath) throw new Error("usage: node check-wasm.mjs OSN_REPLAY_WASM");
const fixtures = new URL("tests/fixtures/", import.meta.url);
const parts = readFileSync(new URL("parts.jsonl", fixtures));
const cases = JSON.parse(readFileSync(new URL("calls.json", fixtures), "utf8"));

// No imports: the module needs nothing from its host.
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const { memory, alloc, replay } = instance.exports;

function run(input, from, to) {
  const ptr = alloc(input.length);
  new Uint8Array(memory.buffer, ptr, input.length).set(input);
  const out = replay(from, to);
  const len = new DataView(memory.buffer).getUint32(out, true);
  return new TextDecoder().decode(new Uint8Array(memory.buffer, out + 4, len));
}

let failed = 0;
for (const c of cases) {
  const got = run(parts, c.from, c.to);
  if (got !== c.out) {
    failed++;
    console.error(`differs for ${c.from}..${c.to}:\n  wasm   ${got.slice(0, 300)}\n  native ${c.out.slice(0, 300)}`);
  }
}
const calls = cases.reduce((n, c) => n + JSON.parse(c.out).calls.length, 0);
for (const [input, from, to] of [[new TextEncoder().encode("{\n"), 0, 86400], [parts, 86400.5, 0]]) {
  if (!("error" in JSON.parse(run(input, from, to)))) {
    failed++;
    console.error(`no error for unreadable input or bounds ${from}..${to}`);
  }
}
if (failed || cases.length === 0) {
  console.error(`osn-replay wasm: ${failed} of ${cases.length + 2} checks failed`);
  process.exit(1);
}
console.log(`osn-replay wasm: ${cases.length} cases (${calls} calls) as native; errors as native`);

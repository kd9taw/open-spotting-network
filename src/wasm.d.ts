// A .wasm import gives the module compiled (wrangler's CompiledWasm rule, and vitest.config.ts
// in the tests): build/osn-replay.wasm, the call rules (src/past-calls.ts).
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

import { execFileSync } from "node:child_process";
import { defineConfig } from "vitest/config";

// The call rules as WebAssembly (decision 212), built from crates/osn-replay before any test
// runs, as wrangler.jsonc's build step builds it before a deploy: the tests load the same file.
execFileSync("tools/build-replay-wasm.sh", ["build/osn-replay.wasm"], { stdio: ["ignore", "ignore", "inherit"] });

// wrangler.jsonc's rules ship src/dxcc-model.json as a Text module: in the Worker, importing it
// gives the file's text, not an object. The tests load it the same way, through Vite's ?raw.
const TEXT = /\/src\/dxcc-model\.json$/;
// In the Worker a .wasm import gives a compiled WebAssembly.Module (wrangler's CompiledWasm
// rule); the tests get the same.
const WASM = /\.wasm$/;
// And a .json.gz import its bytes, as an ArrayBuffer (the rules' Data modules).
const DATA = /\.json\.gz$/;

export default defineConfig({
  plugins: [
    {
      name: "text-modules",
      enforce: "pre",
      async resolveId(source, importer, options) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved && TEXT.test(resolved.id)) return `${resolved.id}?raw`;
      },
      load(id) {
        if (WASM.test(id)) return `import { readFileSync } from "node:fs";\nexport default new WebAssembly.Module(readFileSync(${JSON.stringify(id)}));\n`;
        if (DATA.test(id)) return `import { readFileSync } from "node:fs";\nexport default new Uint8Array(readFileSync(${JSON.stringify(id)})).buffer;\n`;
      },
    },
  ],
});

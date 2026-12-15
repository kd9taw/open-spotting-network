import { defineConfig } from "vitest/config";

// wrangler.jsonc's rules ship src/dxcc-model.json as a Text module: in the Worker, importing it
// gives the file's text, not an object. The tests load it the same way, through Vite's ?raw.
const TEXT = /\/src\/dxcc-model\.json$/;

export default defineConfig({
  plugins: [
    {
      name: "text-modules",
      enforce: "pre",
      async resolveId(source, importer, options) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved && TEXT.test(resolved.id)) return `${resolved.id}?raw`;
      },
    },
  ],
});

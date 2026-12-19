// A .json.gz import gives its bytes (wrangler.jsonc's Data rule, and vitest.config.ts in the tests):
// the reduced forecasts' trees.
declare module "*.json.gz" {
  const bytes: ArrayBuffer;
  export default bytes;
}

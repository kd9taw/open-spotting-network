// The one function test/public-config.test.ts takes from Node, declared here because the
// project does not carry Node's type definitions.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
}

// The functions the tests take from Node's zlib, declared here because the project does
// not carry Node's type definitions.
declare module "node:zlib" {
  export function gzipSync(data: string | Uint8Array): Uint8Array;
  export function gunzipSync(data: Uint8Array): Uint8Array & { toString(encoding: "utf8"): string };
}

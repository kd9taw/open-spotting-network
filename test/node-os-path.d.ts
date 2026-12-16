// The functions the tests take from Node's os and path, declared here because the project does
// not carry Node's type definitions.
declare module "node:os" {
  export function tmpdir(): string;
}
declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
}

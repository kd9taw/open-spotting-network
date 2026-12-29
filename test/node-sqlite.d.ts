// The part of Node's built-in SQLite the tests use, so they need no @types/node.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    function(name: string, options: { deterministic?: boolean }, f: (...args: never[]) => unknown): void;
    prepare(query: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
    };
  }
}

// The part of Node's built-in SQLite the tests use, so they need no @types/node.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    prepare(query: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
    };
  }
}

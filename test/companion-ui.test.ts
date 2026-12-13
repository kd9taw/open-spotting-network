// The Companion's window scripts are plain files the window loads as they are: nothing
// compiles them first. One syntax error stops the whole script and leaves the window dead,
// so each is checked here by node, as the module the window loads it as.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The Worker's types know no child_process: it is loaded untyped and given the one
// signature used here.
type ExecFileSync = (file: string, args: string[], options: { input: string; stdio: "pipe" }) => unknown;
const child = "node:child_process";
const { execFileSync } = (await import(child)) as { execFileSync: ExecFileSync };

const dir = "companion/ui";
const scripts = readdirSync(dir).filter((f) => f.endsWith(".js"));

describe("the Companion window scripts", () => {
  it("are there to check", () => {
    expect(scripts).toContain("app.js");
  });
  it.each(scripts)("%s has no syntax error", (name) => {
    const input = readFileSync(`${dir}/${name}`, "utf8");
    expect(() => execFileSync("node", ["--check", "--input-type=module"], { input, stdio: "pipe" })).not.toThrow();
  });
});

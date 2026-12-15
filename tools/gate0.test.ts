// What tools/gate0.mjs prints about the test on band changes, dropped on 2026-12-15.
import { expect, it } from "vitest";

type ExecFileSync = (file: string, args: string[], o: { encoding: "utf8" }) => string;
// Node's own module, loaded by name: the repository declares no types for it.
const child: string = "node:child_process";
const { execFileSync } = (await import(child)) as { execFileSync: ExecFileSync };

it("says the test on band changes was dropped, and gives no figures for it", () => {
  const out = execFileSync("node", ["tools/gate0.mjs", "--demo"], { encoding: "utf8" });
  expect(out).toContain("The test on band changes (Test B) was dropped on 2026-12-15, with no result published, because the records carried no score.");
  expect(out).not.toMatch(/\d+ events/);
}, 60_000);

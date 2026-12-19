// Every isolate loads the Worker's script, the cron's and each Durable Object's included, and holds
// its source whether or not a part of it ever runs. The DXCC trees (src/dxcc-model.json, 1.27 MB)
// are read by the DXCC cron step only, so wrangler.jsonc's rules ship them as a Text module of
// their own, imported on use, never as part of the script. Checked on wrangler's own dry-run build.
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, expect, it } from "vitest";

// The Worker's types know no child_process or os: they are loaded untyped and given the
// signatures used here.
type ExecFileSync = (file: string, args: string[], options: { env: Record<string, string | undefined>; stdio: "pipe" }) => unknown;
const [child, os, fs] = ["node:child_process", "node:os", "node:fs"];
const { execFileSync } = (await import(child)) as { execFileSync: ExecFileSync };
const { tmpdir } = (await import(os)) as { tmpdir: () => string };
const { mkdtempSync, rmSync } = (await import(fs)) as {
  mkdtempSync: (prefix: string) => string;
  rmSync: (path: string, options: { recursive: true; force: true }) => void;
};
const { env } = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process;

const out = mkdtempSync(`${tmpdir()}/model-modules-`);
afterAll(() => rmSync(out, { recursive: true, force: true }));

it("ships the DXCC trees and the reduced forecasts' as modules of their own, imported on use, not as script source", () => {
  // A dry run builds what a deploy would upload and sends nothing.
  execFileSync("node", ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--outdir", out], {
    env: { ...env, WRANGLER_SEND_METRICS: "false" },
    stdio: "pipe",
  });
  const files = readdirSync(out);
  const script = readFileSync(`${out}/index.js`, "utf8");
  for (const name of ["dxcc-model.json", "bands-reduced-model.json.gz", "dxcc-reduced-model.json.gz", "reach-reduced-model.json.gz", "reach-offset-reduced-model.json.gz"]) {
    const module = files.find((f) => f.endsWith(`-${name}`));
    expect(module, files.join(", ")).toBeDefined();
    expect(readFileSync(`${out}/${module}`)).toEqual(readFileSync(`src/${name}`));
    expect(script).toContain(`import("./${module}")`);
    expect(script).not.toContain(`src/${name}`);
  }
}, 120_000);

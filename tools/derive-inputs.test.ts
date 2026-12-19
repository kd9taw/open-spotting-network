// tools/derive-inputs.mjs on made-up data: the copies a server kept, worked out again from its
// capture and its records, come out the same; anything else shows.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
const { Outcomes } = await import("../src/outcomes");
const { FeedBridge } = await import("../src/feed-bridge");
const { default: worker } = await import("../src/index");
const { playGolden } = await import("../test/inputs-server");
const { joinExport } = await import("./fit-version.mjs");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b));

type Copy = { id: number; at: number; note: { scores: object[]; inputs?: { at: number; row: number; window: string; history: string; of: Record<string, (number | null)[]> } } };
let dir: string, copies: Copy[], records: { at: number; record: object }[], files: { at: number; data: Uint8Array }[];

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const s = await playGolden({ Outcomes, FeedBridge, worker } as never);
  copies = (await s.copies()) as never;
  records = JSON.parse((await s.call("GET", "/v0/outcomes")).text);
  files = (s.feedDb.prepare("SELECT at, data FROM capture ORDER BY at").all() as typeof files);
  log.mockRestore();
  vi.useRealTimers();
  dir = mkdtempSync(join(tmpdir(), "derive-"));
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lines = (xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n") + "\n";
let runs = 0;
function derive(o: { copies?: Copy[]; records?: typeof records; files?: typeof files; args?: string[] } = {}) {
  const d = join(dir, String(++runs));
  mkdirSync(join(d, "capture"), { recursive: true });
  writeFileSync(join(d, "scores.jsonl"), lines(o.copies ?? copies));
  writeFileSync(join(d, "outcomes.jsonl"), lines(o.records ?? records));
  for (const f of o.files ?? files) writeFileSync(join(d, "capture", `${f.at}.gz`), f.data);
  const r = spawnSync("node", ["tools/derive-inputs.mjs", join(d, "scores.jsonl"), join(d, "outcomes.jsonl"), join(d, "capture"), ...(o.args ?? [])], { encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}
/** The copies with one kept number of one station changed. */
const changed = (k: number) => {
  const c = structuredClone(copies), of = c[0]!.note.inputs!.of;
  const row = Object.values(of).find((v) => v[k] !== null)!;
  row[k] = row[k]! + 1;
  return c;
};

describe("derive-inputs", () => {
  it("finds every input of every copy the same, in whatever order the copies come", () => {
    const { status, out } = derive({ copies: [...copies].reverse() });
    expect(out).toContain("30 copies with inputs");
    expect(out).toMatch(/spots: 131 stations checked, 0 differ/);
    expect(out).toMatch(/history: 131 stations checked, 0 differ/);
    expect(status).toBe(0);
    expect(out).not.toMatch(/Q0[A-Z]/);
  }, 60_000);

  it("names the input that differs, for each kept one, and fails", () => {
    const names = ["ops_snr_med", "ops_near1500_snr", "ops_near1500_n", "dx_heard_me30", "dx_heard_me_snr", "dxs_snr_med", "dxs_n30", "dx_prev_n", "dx_prev_ok", "dx_calls_10m"];
    names.forEach((name, k) => {
      const { status, out } = derive({ copies: changed(k) });
      expect(status, name).toBe(1);
      expect(out, name).toMatch(new RegExp(`1 differ: ${name} 1\\b`));
    });
  }, 120_000);

  it("shows a capture file that is missing, and a record that is", () => {
    const i = files.findLastIndex((f) => f.at <= copies[0]!.note.inputs!.row);
    expect(derive({ files: files.filter((_, j) => j !== i) }).status).toBe(1);
    expect(derive({ records: records.slice(40) }).out).toMatch(/history: 131 stations checked, [1-9]\d* differ/);
  }, 60_000);

  it("leaves out, and counts, what it cannot check: no inputs, a window not ready, a capture that starts too late", () => {
    const c = structuredClone(copies);
    delete c[0]!.note.inputs;
    c[1]!.note.inputs!.window = "stale";
    const { status, out } = derive({ copies: c });
    expect(out).toContain("29 copies with inputs, 1 without");
    expect(out).toContain("window: stale 1, ready 28; history: ready 29");
    expect(status).toBe(0);
    const late = derive({ files: files.slice(-20) });
    expect(late.out).toMatch(/30 copies not checked: the capture given does not reach two hours back/);
    expect(late.status).toBe(1);
  }, 60_000);

  it("takes a part of the copies by time", () => {
    const from = new Date(copies[10]!.at).toISOString(), to = new Date(copies[20]!.at).toISOString();
    expect(derive({ args: ["--from", from, "--to", to] }).out).toContain("10 copies with inputs");
  }, 60_000);
});

it("the fit's and the frozen test's export is the same with the inputs in the copies as without", () => {
  const without = copies.map(({ note: { inputs: _, ...note }, ...c }) => ({ ...c, note }));
  const joined = joinExport(records as never, copies as never);
  expect(JSON.stringify(joined)).toBe(JSON.stringify(joinExport(records as never, without as never)));
});

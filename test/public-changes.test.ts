// Keeps api-changes.json, the one record of what changed for programs, honest: its shape,
// and a digest of the public surface (the schemas, the examples, the public routes and the
// limits) that must match the newest entry's. A change to any of them without a new entry
// fails here.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CALL_PER_HOUR, IP_PER_HOUR, MAX_BODY_BYTES, MAX_RECORDS, MAX_TARGETS, PUBLIC, SCORES_PER_HOUR, STATIONS_PER_HOUR } from "../src/intake";
import { HEARD_BANDS_AT_ONCE, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_MAX_BATCHES, HEARD_MAX_DECODES, HEARD_MAX_SLOTS } from "../src/heard";
import { HISTORY_BYTES_A_DAY_AN_ADDRESS, HISTORY_FORMAT_NEWEST, HISTORY_MAX_BYTES_A_CALL, INSTALL_KEY_HEADER, HISTORY_MAX_PART_BYTES, HISTORY_MAX_PARTS_OF_A_DAY, HISTORY_MAX_RAW_BYTES, HISTORY_PARTS_A_DAY, HISTORY_PARTS_A_DAY_AN_ADDRESS } from "../src/heard-history";

type Entry = {
  rev: number; date: string; kind: string; applies: string[]; title: string; what: string; do: string;
  effective: string | null; sunset: string | null; surface: string | null;
};
type Changes = { api: string; policy: string; crates: Record<string, string>; entries: Entry[] };

const text = readFileSync("api-changes.json", "utf8"); // vitest runs from the repository root
const changes = JSON.parse(text) as Changes;
const KINDS = ["added", "changed", "deprecated", "removed", "fixed", "notice"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Every JSON file under `dir`, at any depth, sorted, as paths from the repository root. */
function jsonFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? jsonFiles(`${dir}/${e.name}`) : e.name.endsWith(".json") ? [`${dir}/${e.name}`] : []))
    .sort();
}

/**
 * The digest of what a program is written against. JSON is parsed and written back, so
 * spacing does not count and every value does. Prose (README.md, llms.txt) is left out.
 */
async function surface(): Promise<string> {
  const files = [...jsonFiles("schema/v0"), ...jsonFiles("examples/v0")].map((f) => `${f}\n${JSON.stringify(JSON.parse(readFileSync(f, "utf8")))}`);
  const routes = Object.entries(PUBLIC).map(([path, method]) => `${method} ${path}`).sort();
  const limits = { MAX_BODY_BYTES, MAX_RECORDS, MAX_TARGETS, CALL_PER_HOUR, IP_PER_HOUR, STATIONS_PER_HOUR, SCORES_PER_HOUR };
  const heard = { HEARD_MAX_BATCHES, HEARD_MAX_SLOTS, HEARD_MAX_DECODES, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_BANDS_AT_ONCE };
  const history = { HISTORY_MAX_PART_BYTES, HISTORY_MAX_RAW_BYTES, HISTORY_PARTS_A_DAY, HISTORY_MAX_BYTES_A_CALL, HISTORY_MAX_PARTS_OF_A_DAY, HISTORY_PARTS_A_DAY_AN_ADDRESS, HISTORY_BYTES_A_DAY_AN_ADDRESS, INSTALL_KEY_HEADER, HISTORY_FORMAT_NEWEST };
  const all = [...files, "routes", ...routes, "limits", JSON.stringify(limits), JSON.stringify(heard), JSON.stringify(history)].join("\n");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(all));
  return `sha256:${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("api-changes.json", () => {
  it("names the API and states its policy", () => {
    expect(changes.api).toBe("v0");
    expect(changes.policy.length).toBeGreaterThan(0);
  });

  it("has entries numbered 1, 2, 3 and on, dated in order", () => {
    expect(changes.entries.map((e) => e.rev)).toEqual(changes.entries.map((_, i) => i + 1));
    const dates = changes.entries.map((e) => e.date);
    expect(dates).toEqual([...dates].sort());
  });

  it.each(changes.entries.map((e) => [e.rev, e] as const))("entry %i is complete", (_, e) => {
    expect(Object.keys(e).sort()).toEqual(["applies", "date", "do", "effective", "kind", "rev", "sunset", "surface", "title", "what"]);
    expect(e.date).toMatch(DATE);
    expect(KINDS).toContain(e.kind);
    for (const field of [e.title, e.what, e.do]) expect(field.trim().length).toBeGreaterThan(0);
    if (e.effective !== null) expect(e.effective).toMatch(DATE);
    // The server cannot do something before the entry describing it was written.
    if (e.effective !== null) expect(e.effective >= e.date, `effective ${e.effective} before date ${e.date}`).toBe(true);
    if (e.sunset !== null) expect(e.sunset).toMatch(DATE);
    // A sunset belongs to a deprecation, and a deprecation needs one.
    expect(e.sunset !== null).toBe(e.kind === "deprecated");
    // Entries written before the digest existed have none; every later one has one.
    if (e.surface !== null || e === changes.entries.at(-1)) expect(e.surface).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("names only public routes, each with its method", () => {
    const routes = Object.entries(PUBLIC).map(([path, method]) => `${method} ${path}`);
    for (const e of changes.entries) for (const a of e.applies) expect(routes, `entry ${e.rev}`).toContain(a);
  });

  it("gives the crates' versions as their Cargo.toml files do", () => {
    const version = (name: string) => /^version = "([^"]+)"/m.exec(readFileSync(`crates/${name}/Cargo.toml`, "utf8"))?.[1];
    expect(Object.keys(changes.crates).sort()).toEqual(readdirSync("crates").sort());
    for (const [name, v] of Object.entries(changes.crates)) expect(v, name).toBe(version(name));
  });

  // Decision 69: nothing published names a real station.
  it("carries no callsign but the made-up ones", () => {
    const calls = text.match(/\b[A-Z0-9]{1,3}[0-9][A-Z]{1,4}\b/g) ?? [];
    expect(calls.filter((c) => !["Q0TEST", "Q1DX", "Q2DX"].includes(c))).toEqual([]);
  });

  // The numbers are of a list that is not public, so they tell a reader nothing.
  it("no published reference names a numbered decision", () => {
    const files = [...jsonFiles("schema/v0"), ...jsonFiles("examples/v0"), "examples/v0/README.md", "api-changes.json", "INTEGRATING.md", "README.md", "llms.txt"];
    for (const f of files) expect(readFileSync(f, "utf8").match(/\bdecisions?\s+\d+/gi) ?? [], f).toEqual([]);
  });

  it("is up to date with the public surface", async () => {
    const now = await surface();
    const newest = changes.entries.at(-1)!;
    if (newest.surface !== now) {
      expect.fail(`the public API changed: add an entry to api-changes.json (rev ${newest.rev + 1}) saying what changed for programs, with "surface": "${now}"`);
    }
  });
});

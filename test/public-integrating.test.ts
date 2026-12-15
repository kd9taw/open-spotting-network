// Keeps INTEGRATING.md true: the JSON it shows goes through the server's own validation,
// and the limits it states are the server's.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { CALL_PER_HOUR, IP_PER_HOUR, MAX_BODY_BYTES, MAX_RECORDS, MAX_TARGETS, SCORES_PER_HOUR, STATIONS_PER_HOUR, checkOutcome, checkScore, scoreReply } from "../src/intake";
import { MAX_GAP_MS, NOW_BANDS } from "../src/bands";
import { NEXT_FLOOR } from "../src/dxcc";
import { DXCC_CRON, STALE_MS as DXCC_STALE_MS, dxccNext } from "../src/dxcc-next";
import { MAX_OFFSET, STALE_MS as REACH_STALE_MS, reachReply, reachRoute, type ReachDoc } from "../src/reach";
import { FLOOR } from "../src/stats";
import reachExample from "../examples/v0/reach-reply.json";
import dxccExample from "../examples/v0/dxcc-next-reply.json";
import reachSchema from "../schema/v0/reach-reply.schema.json";
import dxccSchema from "../schema/v0/dxcc-next-reply.schema.json";
import { valid } from "./json-schema";

const guide = readFileSync("INTEGRATING.md", "utf8");
const blocks = [...guide.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
const block = (key: string) => {
  const found = blocks.filter((b) => key in b);
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe("INTEGRATING.md", () => {
  it("shows a score request the server takes, and the reply it gives today", () => {
    const asked = checkScore(block("targets"));
    expect(asked).toMatchObject({ ok: true });
    if (!asked.ok) return;
    const shown = block("scores");
    // The guide stands in for the credit line; the server's own text is not quoted there.
    expect(shown).toEqual({ ...scoreReply(asked.request, shown.asOf as number).reply, attribution: expect.any(String) });
  });

  it("shows a record the server takes", () => {
    const record = block("kind");
    expect(checkOutcome(record, (record.t as number) + 60)).toMatchObject({ ok: true });
  });

  it("states the server's limits", () => {
    for (const said of [
      `at most ${MAX_BODY_BYTES.toLocaleString("en-US")} bytes`,
      `the oldest ${MAX_RECORDS} records`,
      `At most ${MAX_TARGETS}.`,
      `${CALL_PER_HOUR} records an hour from one callsign at one internet address`,
      `${IP_PER_HOUR} an hour from one address`,
      `${SCORES_PER_HOUR} score requests an hour from one internet address`,
      `${STATIONS_PER_HOUR} an hour from one address`,
      `all ${readdirSync("examples/v0/cases").length} cases`,
    ]) expect(guide.replace(/\s+/g, " ")).toContain(said);
  });

  it("shows a GET /v0/reach and a GET /v0/dxcc/next reply cut from the examples, in the schemas' shape", () => {
    // The shown entries are the example's own; the guide stands in for the credit line.
    const reach = block("fields"), dxcc = block("entities");
    expect(valid(reachSchema, reach)).toBe(true);
    expect(valid(dxccSchema, dxcc)).toBe(true);
    expect(reach).toEqual({ ...reachExample, attribution: expect.any(String) });
    expect(dxcc).toEqual({ ...dxccExample, entities: dxccExample.entities.filter((e) => e.id === 230 || e.id === 248), attribution: expect.any(String) });
  });

  it("states the two forecasts' own limits", () => {
    const flat = guide.replace(/\s+/g, " ");
    for (const said of [
      `from -${MAX_OFFSET} to ${MAX_OFFSET}`,
      `fewer than ${FLOOR} stations`,
      `older than ${REACH_STALE_MS / 60_000} minutes`,
      `older than ${DXCC_STALE_MS / 60_000} minutes`,
      `at least \`floor\` (${NEXT_FLOOR})`,
      `${NOW_BANDS.slice(0, -1).map((b) => `\`${b}\``).join(", ")} or \`${NOW_BANDS.at(-1)}\``,
    ]) expect(flat).toContain(said);
    expect(DXCC_CRON.startsWith("7,")).toBe(true); // "a few minutes after the hour"
  });

  // Every request the guide shows or rules out, put to the routes over an empty bucket: a
  // request that is taken finds no figures (503), one that is refused answers 400.
  it("shows requests the two forecasts take, and names ones they refuse", async () => {
    const empty = { get: async () => null } as never;
    const cache = { match: async () => undefined, put: async () => {} };
    const get = async (path: string) => {
      const url = `https://api.openspotting.org${path}`;
      const d = { bucket: empty, cache, now: 0 };
      return path.startsWith("/v0/reach") ? await reachRoute(new Request(url), { ...d, models: () => Promise.reject(new Error("not read")) }) : await dxccNext(new URL(url), d);
    };
    const ask = async (path: string) => (await get(path)).status;
    const shown = [...guide.matchAll(/`GET (\/v0\/(?:reach|dxcc\/next)\?[^`]+)`/g)].map((m) => m[1]!);
    expect(shown).toEqual(["/v0/reach?square=EN52&band=20m", "/v0/reach?square=EN52&band=20m&offset=3", "/v0/dxcc/next?field=EN", "/v0/dxcc/next?field=EN&band=20m"]);
    for (const path of shown) expect(await ask(path), path).toBe(503);
    for (const path of [
      "/v0/reach?square=en&band=20m", "/v0/reach?square=EN52&band=20m&offset=none", "/v0/reach?square=EN52&band=20m&offset=-2.5", "/v0/dxcc/next?field=en",
    ]) expect(await ask(path), path).toBe(503);
    for (const path of [
      "/v0/reach?square=EN52wa&band=20m", "/v0/reach?square=EN52", "/v0/reach?square=EN52&band=20M", "/v0/reach?square=EN52&band=20m&app=yourlogger/1.2.3",
      "/v0/reach?square=EN52&band=20m&band=20m", "/v0/reach?square=EN52&band=20m&offset=%2B3", "/v0/reach?square=EN52&band=20m&offset=2.55", "/v0/reach?square=EN52&band=20m&offset=31",
      "/v0/dxcc/next", "/v0/dxcc/next?field=EN52", "/v0/dxcc/next?field=EN&band=20M", "/v0/dxcc/next?field=EN&app=yourlogger/1.2.3", "/v0/dxcc/next?field=EN&field=EN",
    ]) expect(await ask(path), path).toBe(400);
    // "Wait 60 seconds before the first retry, as Retry-After says", and the body's two keys.
    for (const path of ["/v0/reach?square=EN52&band=20m", "/v0/dxcc/next?field=EN"]) {
      const r = await get(path);
      expect(r.headers.get("retry-after")).toBe("60");
      expect(await r.json()).toEqual({ why: expect.any(String), asOf: null });
    }
    expect(guide.replace(/\s+/g, " ")).toContain("Wait 60 seconds before the first retry, as `Retry-After` says");
  });

  // The route answers 200 with no field after an hour-long gap, and nothing in the reply says so.
  it("says an empty fields list may be a gap in the server's record", () => {
    const gap: ReachDoc = { v: 1, asOf: 1_797_300_000, measured: false, held: true, bands: {} };
    const reply = reachReply(gap, {} as never, "EN52", "20m", null);
    expect(reply.fields).toEqual([]);
    expect(valid(reachSchema, reply)).toBe(true);
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain("a long gap can empty the list, a shorter one can drop fields, and the status is 200 all the same");
    expect(MAX_GAP_MS).toBe(5 * 60_000);
    expect(flat).toContain("a gap of more than five minutes in the hour before `asOf`");
  });

  it("names only files that exist", () => {
    const named = [...guide.matchAll(/(?:schema|examples)\/v0\/[\w.\/-]*\.(?:json|md)/g)].map((m) => m[0]);
    expect(named).toContain("schema/v0/card-reply.schema.json");
    for (const f of named) expect(() => readFileSync(f, "utf8"), f).not.toThrow();
  });
});

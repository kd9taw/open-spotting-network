// Keeps INTEGRATING.md true: the JSON it shows goes through the server's own validation,
// and the limits it states are the server's.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { CALL_PER_HOUR, IP_PER_HOUR, MAX_BODY_BYTES, MAX_RECORDS, MAX_TARGETS, SCORES_PER_HOUR, STATIONS_PER_HOUR, checkOutcome, checkScore, scoreReply } from "../src/intake";
import { MAX_GAP_MS, NOW_BANDS, QUIET_SPOTS, cellOf, fieldIndex } from "../src/bands";
import { STALE_MS as BANDS_STALE_MS, bandsNow, fieldReply, type BandsDoc } from "../src/bands-now";
import { cardRoute, isCardPath } from "../src/cards";
import { PROVISIONAL_RECEIVERS, SECTORS, STALE_S as CARD_STALE_S } from "../src/card-shape";
import { MINIMUMS } from "../src/station-model";
import { NEXT_FLOOR } from "../src/dxcc";
import { DXCC_CRON, STALE_MS as DXCC_STALE_MS, dxccNext } from "../src/dxcc-next";
import { MAX_OFFSET, STALE_MS as REACH_STALE_MS, reachReply, reachRoute, type ReachDoc } from "../src/reach";
import { FLOOR } from "../src/stats";
import reachExample from "../examples/v0/reach-reply.json";
import dxccExample from "../examples/v0/dxcc-next-reply.json";
import heardExample from "../examples/v0/dxcc-heard-reply.json";
import bandsExample from "../examples/v0/bands-now-reply.json";
import cardExample from "../examples/v0/card-reply.json";
import cardBandExample from "../examples/v0/card-band-reply.json";
import cardProvisionalExample from "../examples/v0/card-provisional-reply.json";
import bandsSchema from "../schema/v0/bands-now-reply.schema.json";
import reachSchema from "../schema/v0/reach-reply.schema.json";
import dxccSchema from "../schema/v0/dxcc-next-reply.schema.json";
import heardSchema from "../schema/v0/dxcc-heard-reply.schema.json";
import { HEARD_HELD_S, dxccHeard } from "../src/dxcc-heard";
import { HEARD_WINDOW_S } from "../src/dxcc";
import { LIMITS as PROVISIONAL_LIMITS } from "../src/provisional";
import cardSchema from "../schema/v0/card-reply.schema.json";
import { HEARD_BANDS_AT_ONCE, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_MAX_BATCHES } from "../src/heard";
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
    const reach = block("fields"), dxcc = block("measured");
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
    // The server exposes the header on every reply that carries it (test/dxcc-heard.test.ts).
    expect(guide).not.toContain("a web page cannot read");
    expect(guide.replace(/\s+/g, " ")).toContain("as `Retry-After` says (Task L sends none)");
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

  // Task J: the reply it shows is the example's, cut; the requests it shows are taken, the ones the
  // routes share are refused, and the window is the server's.
  it("shows a GET /v0/dxcc/heard reply cut from the example, and requests the route takes", async () => {
    const heard = block("since");
    expect(valid(heardSchema, heard)).toBe(true);
    expect(heard).toEqual({ ...heardExample, entities: heardExample.entities.filter((e) => e.id === 291 || e.id === 248), attribution: expect.any(String) });
    const cache = { match: async () => undefined, put: async () => {} };
    const bridge = { dxccHeard: async () => ({ state: "cold" as const, asOf: null }) };
    const ask = async (path: string) => (await dxccHeard(new URL(`https://api.openspotting.org${path}`), { bridge, cache, now: 0 })).status;
    const shown = [...guide.matchAll(/`GET (\/v0\/dxcc\/heard\?[^`]+)`/g)].map((m) => m[1]!);
    expect(shown).toEqual(["/v0/dxcc/heard?field=EN", "/v0/dxcc/heard?field=EN&band=20m"]);
    for (const path of shown) expect(await ask(path), path).toBe(503);
    for (const path of ["/v0/dxcc/heard", "/v0/dxcc/heard?field=EN52", "/v0/dxcc/heard?field=EN&app=yourlogger/1.2.3", "/v0/dxcc/heard?field=EN&field=EN"]) {
      expect(await ask(path), path).toBe(400);
    }
    expect(guide.replace(/\s+/g, " ")).toContain(`\`window\`: always ${HEARD_WINDOW_S / 60}`);
  });

  // Task K: the example is what the server makes of its own cells, best and highest included, and
  // the reply shown is the example's, cut.
  it("shows a GET /v0/bands/now reply cut from the example, which the server would give, and requests the route takes", async () => {
    const shown = block("regions") as unknown as typeof bandsExample;
    expect(valid(bandsSchema, shown)).toBe(true);
    expect(shown).toEqual({ ...bandsExample, regions: bandsExample.regions.filter((r) => r.field === "JO" || r.field === "QF"), attribution: expect.any(String) });
    const en = fieldIndex("EN"), cells: BandsDoc["cells"] = [];
    for (const r of bandsExample.regions)
      for (const [list, from, to] of [[r.out, en, fieldIndex(r.field)], [r.in, fieldIndex(r.field), en]] as const)
        for (const b of list) cells.push([cellOf(NOW_BANDS.indexOf(b.band as never), from, to), b.open, b.next, b.usual, b.days]);
    expect(bandsExample).toEqual(fieldReply({ v: 1, asOf: bandsExample.asOf, measured: true, cut: "", cells }, "EN"));
    const cache = { match: async () => undefined, put: async () => {} };
    const ask = (path: string, doc: unknown = null, now = 0) =>
      bandsNow(new URL(`https://api.openspotting.org${path}`), { bucket: { get: async () => doc && { json: async () => doc } } as never, cache, now });
    const asked = [...guide.matchAll(/`GET (\/v0\/bands\/now\?[^`]+)`/g)].map((m) => m[1]!);
    expect(asked).toEqual(["/v0/bands/now?field=EN"]);
    for (const path of [...asked, "/v0/bands/now?field=en", "/v0/bands/now?field=EN&band=20m"]) expect((await ask(path)).status, path).toBe(503);
    for (const path of ["/v0/bands/now", "/v0/bands/now?field=EN52"]) expect((await ask(path)).status, path).toBe(400);
    // The age the shared section gives for band figures, and the 503's body and header.
    const doc = { v: 1, asOf: 1_796_904_000, measured: true, cut: "", cells: [] }, at = doc.asOf * 1000;
    expect((await ask(asked[0]!, doc, at + BANDS_STALE_MS)).status).toBe(200);
    const late = await ask(asked[0]!, doc, at + BANDS_STALE_MS + 1);
    expect([late.status, late.headers.get("retry-after"), await late.json()]).toEqual([503, "60", { why: expect.any(String), asOf: doc.asOf }]);
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain(`reach and band figures older than ${BANDS_STALE_MS / 60_000} minutes`);
    expect(flat).toContain(`fewer than ${QUIET_SPOTS.toLocaleString("en-US")} reports`);
  });

  // Task L: the reply shown is the example's, cut; every field and status the schema has is named.
  it("shows a report card reply cut from the example, names every part, and states the card's limits", async () => {
    const shown = block("stale");
    expect(valid(cardSchema, shown)).toBe(true);
    expect(shown).toEqual({ ...cardExample, bands: cardExample.bands.filter((b) => b.mode === "FT8"), limits: [expect.any(String)], attribution: expect.any(String) });
    const flat = guide.replace(/\s+/g, " ");
    const task = flat.slice(flat.indexOf("### Task L."), flat.indexOf("## 3. Acceptance checklist"));
    for (const name of [...cardSchema.properties.status.enum, ...Object.keys(cardSchema.properties), ...Object.keys(cardBandExample.bands[0]!).filter((k) => k !== "mode")])
      expect(task, name).toContain(`\`${name}\``);
    for (const said of [
      `needs at least ${MINIMUMS.sending}`, `${PROVISIONAL_RECEIVERS[0]} or more receivers have heard it so far`, `more than ${CARD_STALE_S / 3600} hours old`,
      `less than ${MINIMUMS.patternSpread} dB`, `under ${MINIMUMS.hourSwing} dB`, SECTORS.slice(0, -1).join(", "), "`Q1DX%2FP`",
    ]) expect(task).toContain(said);
    const cache = { match: async () => undefined, put: async () => {} };
    const ask = (path: string) => {
      const url = new URL(`https://api.openspotting.org${path}`);
      expect(isCardPath(url.pathname), path).toBe(true);
      return cardRoute(new Request(url), url, { bucket: { get: async () => null }, cache, now: 0 });
    };
    const asked = [...guide.matchAll(/`GET (\/v0\/stations\/Q0TEST\/card[^`]*)`/g)].map((m) => m[1]!);
    expect(asked).toEqual(["/v0/stations/Q0TEST/card", "/v0/stations/Q0TEST/card?band=20m"]);
    for (const path of [...asked, "/v0/stations/q0test/card", "/v0/stations/Q1DX%2FP/card", "/v0/stations/Q0TEST/card?app=x"]) {
      const r = await ask(path);
      expect([r.status, r.headers.get("retry-after"), await r.json()], path).toEqual([503, null, { why: expect.any(String) }]);
    }
    for (const path of ["/v0/stations/QTEST/card", "/v0/stations/Q0TEST/card?band=20M"]) expect((await ask(path)).status, path).toBe(400);
    expect(isCardPath("/v0/stations/Q1DX/P/card")).toBe(false);
    expect(task).toContain("a 404 (an unknown address) or a 405 (a method other than `GET`) is plain text");
    expect(task).toContain("`false` does not mean \"no change\"");
    expect(task).toContain("the `asOf` of the reply it holds for the same address, `band` included");
  });

  it("gives one row of waits for a 503 and for every other failure, and 90 seconds of asking after the figures close", () => {
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain("The 60 seconds are only for a 503 that is the first failure since a success");
    expect(flat).toContain("may go on asking for up to 90 seconds after the operator closes the figures, still no sooner than the table allows");
    expect(readFileSync("llms.txt", "utf8")).toContain("(or up to 90 seconds after they close; when the operator turns the switch off, stop at once)");
  });

  // Task J is one of the optional figures everywhere the others are named, and has their limits.
  it("brings Task J into the intro, the rules, the checklist and llms.txt, with its own limits", () => {
    const flat = guide.replace(/\s+/g, " ");
    expect(flat).toContain("(Task J)");
    expect(flat).not.toMatch(/Tasks H and I\b|Tasks H to J, if built/);
    expect(flat.match(/Tasks H to L, if built/g)).toHaveLength(3);
    const j = flat.slice(flat.indexOf("### Task J."), flat.indexOf("## 3. Acceptance checklist"));
    for (const said of ["**When to ask.** Only while the figures are on the screen", "never in the background", "**What a program must not do with them.**", "rule 1"]) {
      expect(j).toContain(said);
    }
    const llms = readFileSync("llms.txt", "utf8");
    expect(llms).not.toContain("- For both:");
    expect(llms).toContain("- For the four area figures above (bands, reach, both DXCC calls):");
  });

  it("names only files that exist", () => {
    const named = [...guide.matchAll(/(?:schema|examples)\/v0\/[\w.\/-]*\.(?:json|md)/g)].map((m) => m[0]);
    expect(named).toContain("schema/v0/card-reply.schema.json");
    for (const f of named) expect(() => readFileSync(f, "utf8"), f).not.toThrow();
  });

  // The examples' times are fixed, so a program that keeps the guide's age limits shows none of
  // their figures: the Checks' mocks must move them, as the server's own limits show.
  it("has the Checks of Tasks H and I move the examples' times to the present", async () => {
    const flat = guide.replace(/\s+/g, " ");
    const cache = { match: async () => undefined, put: async () => {} };
    const status = async (example: { asOf: number }, now: number) => {
      const doc = { ...example, bands: {}, fields: [], measured: false, held: false };
      const d = { bucket: { get: async () => ({ json: async () => doc }) } as never, cache, now };
      return (example === reachExample
        ? await reachRoute(new Request("https://api.openspotting.org/v0/reach?square=EN52&band=20m"), { ...d, models: async () => ({}) as never })
        : await dxccNext(new URL("https://api.openspotting.org/v0/dxcc/next?field=EN"), d)).status;
    };
    for (const [example, limit, step, said] of [
      [reachExample, REACH_STALE_MS, 900, "`asOf` is the latest quarter hour and `nextAsOf` 15 minutes later"],
      [dxccExample, DXCC_STALE_MS, 3600, "`asOf` is the latest whole hour and `nextAsOf` one hour later"],
    ] as const) {
      const at = example.asOf * 1000;
      expect(await status(example, at + limit)).toBe(200);
      expect(await status(example, at + limit + 1)).toBe(503);
      expect(Date.now()).toBeGreaterThan(at + limit); // unmoved: too old to show
      expect(example.nextAsOf - example.asOf).toBe(step);
      expect(step * 1000).toBeLessThan(limit); // moved as said: never too old
      expect(flat).toContain(said);
    }
    expect(flat.match(/With the example's own times, which are long past, no figures appear/g)).toHaveLength(3);
  });

  it("treats the report card as no longer a DRAFT, and states the rev, Task J's GET and the decode upload (site audit, 2026-12-16)", () => {
    const flat = guide.replace(/\s+/g, " ");
    const llms = readFileSync("llms.txt", "utf8");
    for (const text of [flat, llms]) expect(text).not.toContain("still a DRAFT");
    expect(flat).not.toContain("report card (DRAFT)");
    expect(flat).toContain("as of 2026-12-31 (rev 77 of `api-changes.json`");
    expect(flat).toContain("A `GET` of Tasks H to L carries the same `User-Agent` and no `app`");
    expect(flat).toContain("A fourth, optional: sending what the radio decodes, `POST /v0/heard` (rev 37 of `api-changes.json`).");
    expect(llms).toContain("programs send contact-outcome records and, with the operator's consent, what the radio decoded, and read figures built from public reception reports");
    expect(llms).toContain(`POST /v0/heard (decodes): ${HEARD_CALL_PER_HOUR} requests an hour from one callsign at one address and ${HEARD_IP_PER_HOUR} from one address, at most ${HEARD_MAX_BATCHES} batches in a request, ${HEARD_BANDS_AT_ONCE} bands at once.`);
    expect(llms).toContain("and where a station is likely to be heard. A contact score");
  });

  it("names the card's status value that rules out offset", () => {
    expect(cardSchema.properties.status.enum).toContain("provisional");
    expect(guide.replace(/\s+/g, " ")).toContain("If the card's `status` is `provisional`, leave `offset` out");
  });

  // How long a program may go on with what the operator's own card said (the owner, 2026-12-30):
  // the figure up to the oldest card the gain was measured with, `none` for a short while only.
  const CARD_FIGURE_DAYS = 12, NONE_MINUTES = 15;
  const words = (text: string) => text.replace(/\s+/g, " ");
  const llmsReach = () => readFileSync("llms.txt", "utf8").split("\n").find((l) => l.includes("GET /v0/reach?"))!;
  const task = (from: string, to: string) => words(guide).split(`### Task ${from}.`)[1]!.split(`### Task ${to}.`)[0]!;

  it("says how old the card behind offset may be, and that no program asks for the card by itself", () => {
    const h = task("H", "I");
    expect(h).toContain(`The figure may be used until the card it came from is ${CARD_FIGURE_DAYS} days old, counted from the card's \`asOf\`, also when its \`stale\` is true. After that, leave \`offset\` out.`);
    expect(h).toContain("It is renewed when the operator opens their card again: what the new card says then takes its place. A program never asks for the card by itself for this.");
    expect(llmsReach()).toContain(`use the figure until its card is ${CARD_FIGURE_DAYS} days old, counted from the card's asOf; a program must not fetch the card on its own to renew the figure: it is renewed when the operator opens the card again;`);
  });

  it("gives offset=none one meaning in the guide, the schema and llms.txt: the operator's own card, just read, has the status none", () => {
    expect(cardSchema.properties.status.enum).toContain("none");
    const h = task("H", "I"), schema = reachSchema.properties.offset.description;
    expect(h).toContain(`Send \`offset=none\` only when the operator's own card, just read, has the \`status\` \`none\`: for ${NONE_MINUTES} minutes after that reply and no longer.`);
    expect(h).toContain("Leaving `offset` out is always allowed.");
    expect(guide.replace(/\s+/g, " ")).toContain(`no figure from a card more than ${CARD_FIGURE_DAYS} days old, counted from its \`asOf\`, and no \`offset=none\` later than ${NONE_MINUTES} minutes after the reply with the \`status\` \`none\``);
    expect(h).toContain(`Such a card is not proof of silence: the server follows at most ${PROVISIONAL_LIMITS.newcomers.toLocaleString("en-US")} stations that have no daily card, and counts new reports once a quarter hour.`);
    expect(schema).toContain("the word none when the program sent none, which is only for a station whose own card, just read, has the status none");
    expect(schema).toContain("run high for one nobody has heard for more than five days");
    expect(llmsReach()).toContain(`offset=none is only for when that card, just read, has the status none, for ${NONE_MINUTES} minutes after that reply; leaving offset out is always allowed`);
    for (const text of [h, schema, llmsReach()]) expect(text).not.toMatch(/no sending figure on the band; or|also knows that nobody|in the last day/);
  });

  it("has Task H's check cover offset with the published cards", () => {
    const sending = (band: string) => cardExample.bands.find((b) => b.mode === "FT8" && b.band === band)!;
    expect([cardExample.status, sending("20m").sending?.db, sending("15m").sending, sending("15m").early?.db]).toEqual(["full", 2.1, null, -1.8]);
    expect(cardProvisionalExample.status).toBe("provisional");
    // The example's own time is too long past for the rule: the check has to move it.
    expect(Date.now() / 1000 - cardExample.asOf).toBeGreaterThan(CARD_FIGURE_DAYS * 86400);
    const check = task("H", "I").split("**Check.**")[1]!;
    for (const said of [
      "With `examples/v0/card-reply.json` as the operator's own card, its `asOf` moved to the last midnight UTC: the request for 20m carries `offset=2.1`, the one for 15m carries no `offset`, and none carries -1.8.",
      `With that \`asOf\` ${CARD_FIGURE_DAYS + 1} days ago, no request carries \`offset\`, and the program does not ask for the card.`,
      "With `examples/v0/card-provisional-reply.json`, its `asOf` moved to the latest quarter hour, no request carries `offset`.",
      `With a card whose \`status\` is \`none\`, no request carries \`offset=none\` later than ${NONE_MINUTES} minutes after that reply.`,
    ]) expect(check).toContain(said);
  });

  it("says to send the card's figure unrounded, how the server rounds it, and what to do past the range", () => {
    const h = task("H", "I");
    expect(h).toContain("Send `sending.db` as the card gives it; do not round it.");
    expect(h).toContain("The server rounds it to a whole dB, a half upwards (2.5 to 3, -2.5 to -2)"); // test/reach.test.ts
    expect(h).toContain(`A figure beyond -${MAX_OFFSET} or ${MAX_OFFSET} is refused with 400: leave \`offset\` out.`);
  });

  it("says when a held line of Task J is dropped, and how a time ahead of the clock is shown", () => {
    const j = task("J", "K"), italy = heardExample.entities.find((e) => e.id === 248)!.bands[0]!.last;
    expect(j).toContain("Drop a line once its `last` is more than `window` minutes before the present time.");
    expect(j).toContain('A time later than the present is shown as "just now"');
    const minutes = Math.ceil((italy + HEARD_WINDOW_S - heardExample.asOf) / 60);
    expect(j).toContain(`With the mock stopped after that reply, Italy on 15m is gone ${minutes} minutes later and every line after ${HEARD_WINDOW_S / 60}.`);
  });

  it("gives Task J a shortest time between two requests, whatever nextAsOf says", () => {
    expect(task("J", "K")).toContain(`never send the same request again sooner than ${HEARD_HELD_S} seconds after the last one, whatever \`nextAsOf\` says`);
    expect(guide).toContain("| `GET /v0/dxcc/heard` | at most once a minute | `nextAsOf`, and 1 minute after the last request |");
    expect(guide.replace(/\s+/g, " ")).toContain(`(Task J: \`nextAsOf\`, and ${HEARD_HELD_S} seconds after the last request)`);
    const line = readFileSync("llms.txt", "utf8").split("\n").find((l) => l.startsWith("- DXCC heard in the last minutes:"));
    expect(line).toContain(`never repeat the same request within ${HEARD_HELD_S} seconds`);
    expect(line).toContain(`Drop a line once its last is more than ${HEARD_WINDOW_S / 60} minutes before the present time.`);
  });

  it("says in the schemas of the four area figures what an error carries", () => {
    for (const schema of [reachSchema, heardSchema, dxccSchema, bandsSchema])
      expect(schema.description).toContain('Errors are a 400 with {"why": ...}, a 503 with {"why": ..., "asOf": ...} or a 405 in plain text: go by the status; why is for display only, and the body may be missing.');
  });
});

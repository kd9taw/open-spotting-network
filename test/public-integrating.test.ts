// Keeps INTEGRATING.md true: the JSON it shows goes through the server's own validation,
// and the limits it states are the server's.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { CALL_PER_HOUR, IP_PER_HOUR, MAX_BODY_BYTES, MAX_RECORDS, MAX_TARGETS, SCORES_PER_HOUR, STATIONS_PER_HOUR, checkOutcome, checkScore, scoreReply } from "../src/intake";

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
});

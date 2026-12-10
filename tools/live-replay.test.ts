// The server's live score on real reports: the last 25 minutes of the local capture are
// loaded into the store as the bridge would hold them. Skipped where there is no capture.
// It lives with the tools because it reads files: the Worker's typecheck has no Node types.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BandStore, gunzipSpots, type CaptureRows } from "../src/band-store";
import { base } from "../src/gate0";
import { cell, hearsYou, summarise } from "../src/live-score";
import { CURVES } from "../src/score-curves";
import type { Spot } from "../src/spot";

const DIR = "data/capture";
const none: CaptureRows = { insert: (at) => at, oldest: () => undefined, delete() {}, totalBytes: () => 0, after: () => undefined };

describe.skipIf(!existsSync(DIR))("the live score on the real capture", () => {
  it("answers as the measured method does, quickly, for the busiest band", async () => {
    const files = readdirSync(DIR).sort();
    const spots: Spot[] = [];
    for (const f of files.slice(-60)) for (const s of await gunzipSpots(new Uint8Array(readFileSync(`${DIR}/${f}`)))) spots.push(s);
    const end = spots.reduce((m, s) => Math.max(m, s.rxTime), 0);
    const recent = spots.filter((s) => s.rxTime > end - 25 * 60);
    const store = new BandStore({ now: () => end * 1000, rows: { ...none }, maxBytes: 1e12, onEvent() {}, maxRowSpots: 1e9 });
    await store.add(recent);

    const on20 = recent.filter((s) => s.band === "20m" && s.mode === "FT8" && /^[A-R]{2}\d{2}/i.test(s.senderGrid) && /^[A-R]{2}\d{2}/i.test(s.receiverGrid));
    const want = summarise(on20.map((s) => ({ sender: base(s.senderCall), receiver: base(s.receiverCall), senderCell: cell(s.senderGrid), receiverCell: cell(s.receiverGrid) })));
    const me = on20[0]!;
    const targets = [...new Set(on20.map((s) => s.receiverCall))].slice(0, 30).concat([...new Set(on20.map((s) => s.senderCall))].slice(0, 30));

    const heap = process.memoryUsage().heapUsed, t0 = performance.now();
    const got = await store.hearsYou(CURVES, { call: me.senderCall, grid: me.senderGrid }, "20m", "FT8", targets);
    const first = performance.now() - t0;
    const t1 = performance.now();
    await store.hearsYou(CURVES, { call: me.senderCall, grid: me.senderGrid }, "20m", "FT8", targets);
    const again = performance.now() - t1;
    console.log(`${recent.length} reports held, ${on20.length} on 20 m FT8; first answer ${first.toFixed(0)} ms, next ${again.toFixed(2)} ms; heap grew ${((process.memoryUsage().heapUsed - heap) / 1e6).toFixed(1)} MB; scored ${got.filter(Boolean).length} of ${targets.length}`);

    expect(got).toEqual(targets.map((dx) => hearsYou(want, CURVES, { call: base(me.senderCall), cell: cell(me.senderGrid) }, base(dx))));
    expect(got.filter(Boolean).length).toBeGreaterThan(30);
    for (const g of got) if (g) expect(g.h).toBeGreaterThanOrEqual(0), expect(g.h).toBeLessThanOrEqual(1);
    expect(again).toBeLessThan(5);
  }, 120_000);
});

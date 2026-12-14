// The provisional figures' memory in the cron (src/provisional.ts, src/frozen.ts). It lives with
// the tools because it measures the heap with Node's own collector: the Worker's typecheck has
// no Node types. Every callsign here is made up (Q prefix).
import v8 from "node:v8";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { frozenKey } from "../src/card-shape";
import { frozenText, openProvisional } from "../src/provisional";

describe("fix 3: the frozen offsets are small in the cron's isolate", () => {
  // The cron runs in the Worker's 128 MB scheduled isolate. Offsets for 150,000 stations x 3
  // bands in each mode, as large as a busy week's: what opening them keeps in memory, measured
  // with the collector run before and after.
  it("150,000 stations x 3 bands in each mode: at most 20 MB kept once opened", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    let seed = 5;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const files = new Map<string, Uint8Array>();
    for (const mode of ["FT8", "FT4"]) {
      const calls = Array.from({ length: 150_000 }, (_, i) => `Q${i % 10}${mode === "FT8" ? "F" : "G"}${i}`).sort();
      const offsets: number[] = [];
      for (let i = 0; i < calls.length; i++) for (const band of [3, 5, 7]) offsets.push(i * 11 + band, Math.round((rnd() * 12 - 6) * 1000) / 1000, Math.round((rnd() * 10 - 5) * 1000) / 1000);
      const middle: number[] = [];
      for (let k = 0; k < 11 * 324; k++) if (rnd() < 0.4) middle.push(k, 0.5);
      files.set(frozenKey(mode), new TextEncoder().encode(frozenText({ v: 1, mode, asOf: 1, held: null, provisionalHeld: [null, null], calls, offsets, middle, withheld: [] })));
    }
    const bucket = {
      async get(key: string) {
        const bytes = files.get(key);
        // A copy, as a body fetched from the bucket is.
        return bytes ? { arrayBuffer: async () => bytes.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(bytes)) } : null;
      },
      async put() {},
    };
    const used = () => (gc(), gc(), process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers);
    const before = used();
    const prov = await openProvisional(bucket, Date.UTC(2026, 11, 14));
    const kept = used() - before;
    expect(prov).not.toBeNull();
    expect(kept).toBeLessThan(20e6);
  }, 60_000);
});

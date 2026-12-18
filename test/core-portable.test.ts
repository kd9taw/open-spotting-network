// Keeps the model, scoring, grading and version code free of Cloudflare, so a relay or model
// service on any host (and the offline tools) can run it unchanged. Only the six shells below
// may touch the platform: the Worker entry, the three Durable Objects, the capture-row
// adapter in band-store.ts (an injected interface; the store itself stays portable), and the
// owner's copy routes in copy.ts (decision 203).
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SHELLS = new Set(["index.ts", "feed-bridge.ts", "outcomes.ts", "heard-object.ts", "band-store.ts", "copy.ts"]);
const PLATFORM = /cloudflare:|\bDurableObject\b|\bSqlStorage\b|\bR2Bucket\b|\bExecutionContext\b|\benv\.[A-Z]/;
const files = readdirSync("src").filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
const source = (f: string) => readFileSync(`src/${f}`, "utf8");

describe("the core is portable", () => {
  it.each(files.filter((f) => !SHELLS.has(f)))("%s names no Cloudflare API", (f) => {
    expect(source(f)).not.toMatch(PLATFORM);
  });

  it.each(files.filter((f) => !SHELLS.has(f)))("%s imports no shell", (f) => {
    const imports = [...source(f).matchAll(/from "\.\/([\w-]+)"/g)].map((m) => `${m[1]}.ts`);
    expect(imports.filter((i) => SHELLS.has(i))).toEqual([]);
  });

  it("band-store.ts touches the platform only in its capture-row adapter", () => {
    const outside = source("band-store.ts").replace(/export function captureRows[\s\S]*?\n}\n/, "");
    expect(outside).not.toMatch(PLATFORM);
  });
});

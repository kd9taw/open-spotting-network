// The reduced forecasts' trees: fitted with yesterday's windows left out, read only when one of
// those is missing. Each is a gzipped Data module (wrangler.jsonc's rules).
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { FEATURES, chance, type Tree } from "../src/bands";
import { INPUTS } from "../src/dxcc";
import { FIELD_FEATURES, OFFSET_FEATURES } from "../src/reach";
import golden from "./reduced-golden.json";

type Trees = { features: string[]; cut: string; cells?: number[]; fields?: string[] | null; modes?: string[]; trees: Tree[] };
const text = async (m: Promise<unknown>) => JSON.parse(((await m) as { default: string }).default) as Trees;
const unpacked = async (m: Promise<{ default: ArrayBuffer }>) => JSON.parse(gunzipSync(new Uint8Array((await m).default)).toString("utf8")) as Trees;
const whole = async (m: Promise<unknown>) => ((await m) as { default: Trees }).default;

const bands = ["s_y", "r_y", "o_y", "s_yn", "r_yn", "o_yn", "s_yp", "r_yp", "o_yp", "up_oy", "dn_oy", "fsy", "fry"];
const all: [keyof typeof golden, readonly string[], string[], () => Promise<Trees>, () => Promise<Trees>][] = [
  ["bands-reduced-model", FEATURES, bands, () => unpacked(import("../src/bands-reduced-model.json.gz")), () => whole(import("../src/bands-model.json"))],
  ["dxcc-reduced-model", INPUTS, ["yd", "ydp", "ydn", "gyd", "gayd", "nbyd"], () => unpacked(import("../src/dxcc-reduced-model.json.gz")), () => text(import("../src/dxcc-model.json"))],
  ["reach-reduced-model", FIELD_FEATURES, ["aY"], () => unpacked(import("../src/reach-reduced-model.json.gz")), () => whole(import("../src/reach-model.json"))],
  ["reach-offset-reduced-model", OFFSET_FEATURES, ["aY"], () => unpacked(import("../src/reach-offset-reduced-model.json.gz")), () => whole(import("../src/reach-offset-model.json"))],
];

it.each(all)("%s: never reads yesterday, gives LightGBM's own chances, and covers what the full trees do from the same cut", async (name, inputs, yesterday, reduced, full) => {
  const m = await reduced(), f = await full();
  expect(m.features).toEqual([...inputs]);
  const read = new Set(m.trees.flatMap((t) => t.f.map((i) => m.features[i]!)));
  expect(yesterday.filter((n) => !m.features.includes(n))).toEqual([]);
  expect(yesterday.filter((n) => read.has(n))).toEqual([]);
  const rows = (golden[name] as { x: number[]; p: number }[]);
  expect(rows.length).toBeGreaterThanOrEqual(20);
  for (const r of rows) expect(Math.abs(chance(m, r.x) - r.p)).toBeLessThan(1e-9);
  expect([m.cut, m.cells, m.fields, m.modes]).toEqual([f.cut, f.cells, f.fields, f.modes]);
});

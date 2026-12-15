// The check's rows, from replay.mjs's output with the server's own code: at each sampled quarter
// end T, per band, up to PER senders in each of four situations among those reported in the
// hour from T; for each, one row per receiving field the server would list, its inputs from
// src/reach.ts's reachDoc and reachRows (with the sender's card figure, or none), and the
// target: a receiver in that field reports the sender in [T, T + 60 min). Senders are the
// server's 32-bit station hash, made dense here; nothing names a station.
//   node --experimental-transform-types tools/reach/rows.mjs <repo> <replay dir> <cards bucket dir> <out dir> <train from ISO> <cut ISO> <judge to ISO> <train T> <judge T>
// Train T are sampled from [train from, cut - 60 min], judged T from [cut, judge to - 60 min].
// The card figure for a row on day D is the FT8 sending figure (sending.db, full cards) of the
// daily run for day D - 1 (cards/v1/<D 00:00Z>/), so never built from the judged hour's day.
// Situations (labels for judging, never inputs): 0 on air (reported on the band in the last
// 15 min), 1 start (in the last 10 min, and on no band in the 50 before), 2 pre (on no band in
// the last hour), 3 cold (on no band in the last 24 hours). A band is used at T when 20 senders
// are reported on it in the next hour and 20 receivers reported on it in the last.
// Writes X.f32 (rows x OFFSET_FEATURES), base.f32 (ar60, ar15, arY: the baseline's area rates,
// the sender left out), meta.i32 (T quarter index, band, situation, sender, field, y, has
// figure, sender's square as field * 100 + digits), names.json.
import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { docAt, server } from "./inputs.mjs";

const [tree, rep, cardsDir, out, fromIso, cutIso, toIso, nTrainS, nJudgeS] = process.argv.slice(2);
const S = await server(tree), { B, R } = S;
const Q = B.QUARTER_MS, H = B.HOUR_MS, DAY = B.DAY_MS, PER = 30, NF = R.OFFSET_FEATURES.length, NFF = R.FIELD_FEATURES.length;
const FROM = Date.parse(fromIso), CUT = Date.parse(cutIso), TO = Date.parse(toIso);

// Seeded draws, so the rows are the same on every run.
let seed = 7;
const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0), (seed >>> 0) / 4294967296);
const sample = (a, k) => {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, k);
};

// ---- the spots, joined in time order
const parts = readdirSync(`${rep}/spots`).filter((f) => f.endsWith(".at")).map((f) => Number(f.slice(0, -3))).sort((a, b) => a - b);
const load = (k, T) => parts.map((p) => { const b = readFileSync(`${rep}/spots/${p}.${k}`); return new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT); });
const join = (arrs, T) => { const n = arrs.reduce((a, x) => a + x.length, 0), o = new T(n); let i = 0; for (const x of arrs) o.set(x, i), (i += x.length); return o; };
const at = join(load("at", Uint32Array), Uint32Array), band = join(load("band", Uint8Array), Uint8Array);
const sq = join(load("sq", Uint16Array), Uint16Array), rf = join(load("rf", Uint16Array), Uint16Array);
const sidH = join(load("sid", Uint32Array), Uint32Array), ridH = join(load("rid", Uint32Array), Uint32Array);
const NS = at.length;
for (let i = 1; i < NS; i++) if (at[i] < at[i - 1]) throw new Error(`spots out of order at ${i}`);
// Dense sender and receiver numbers.
const dense = new Map();
const sid = new Uint32Array(NS), rid = new Uint32Array(NS);
for (let i = 0; i < NS; i++) {
  let v = dense.get(sidH[i]); if (v === undefined) dense.set(sidH[i], (v = dense.size)); sid[i] = v;
  let w = dense.get(ridH[i]); if (w === undefined) dense.set(ridH[i], (w = dense.size)); rid[i] = w;
}
console.log("spots", NS, "stations", dense.size, new Date(at[0] * 1000).toISOString(), new Date(at[NS - 1] * 1000).toISOString());
const lower = (t) => { let lo = 0, hi = NS; while (lo < hi) { const m = (lo + hi) >> 1; if (at[m] < t) lo = m + 1; else hi = m; } return lo; };

// ---- the cards' sending figures by day: dense station -> Float32Array(11), NaN for none
const cards = new Map();
function cardsFor(dayStart) {
  if (cards.has(dayStart)) return cards.get(dayStart);
  const dir = `${cardsDir}/cards/v1/${dayStart / 1000}`;
  const m = new Map();
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const shard = JSON.parse(gunzipSync(readFileSync(`${dir}/${f}`)).toString());
      for (const [call, st] of Object.entries(shard.stations)) {
        const ft8 = st.modes?.FT8;
        if (!ft8) continue;
        const d = dense.get(B.stationId(call));
        if (d === undefined) continue;
        let v = m.get(d);
        for (const [b, c] of Object.entries(ft8)) {
          const db = c?.sending?.db;
          if (typeof db !== "number") continue;
          if (!v) m.set(d, (v = new Float32Array(11).fill(NaN)));
          v[B.NOW_BANDS.indexOf(b)] = db;
        }
      }
    }
  }
  console.log("cards for", new Date(dayStart).toISOString().slice(0, 10), existsSync(dir) ? m.size : "none");
  cards.set(dayStart, m);
  return m;
}

const quarterEnds = (a, b) => { const o = []; for (let t = Math.ceil(a / Q) * Q; t <= b; t += Q) o.push(t); return o; };
const Ts = [...sample(quarterEnds(FROM, CUT - H), Number(nTrainS)), ...sample(quarterEnds(CUT, TO - H), Number(nJudgeS))].sort((a, b) => a - b);

const fx = openSync(`${out}/X.f32`, "w"), fb = openSync(`${out}/base.f32`, "w"), fm = openSync(`${out}/meta.i32`, "w");
writeFileSync(`${out}/names.json`, JSON.stringify(R.OFFSET_FEATURES));
const lastSeen = new Float64Array(dense.size).fill(-Infinity);
let sweep = 0, rows = 0, skipped = 0;
const key = (s, f) => s * 400 + f;
const t0 = Date.now();
for (const T of Ts) {
  const t = T / 1000;
  const doc = docAt(S, rep, T);
  if (!doc || !doc.measured || !doc.held) { skipped++; continue; }
  for (const e = lower(t); sweep < e; sweep++) lastSeen[sid[sweep]] = at[sweep];
  const nb = B.NOW_BANDS.length;
  const per = () => Array.from({ length: nb }, () => new Set());
  const early = new Set(), l15 = per(), l10 = per(), p60 = per(), own60 = per(), own15 = per(), recv = per();
  const in60 = per(), in15 = per(); // key(sender, its field)
  for (let i = lower(t - 3600), e = lower(t); i < e; i++) {
    const b = band[i], s = sid[i], f = Math.floor(sq[i] / 100);
    if (at[i] < t - 600) early.add(s);
    p60[b].add(s); recv[b].add(rid[i]); own60[b].add(key(s, rf[i])); in60[b].add(key(s, f));
    if (at[i] >= t - 900) { l15[b].add(s); own15[b].add(key(s, rf[i])); in15[b].add(key(s, f)); }
    if (at[i] >= t - 600) l10[b].add(s);
  }
  const next = Array.from({ length: nb }, () => new Map()), heard = per();
  for (let i = lower(t), e = lower(t + 3600); i < e; i++) {
    const b = band[i], s = sid[i];
    if (!next[b].has(s)) next[b].set(s, sq[i]);
    heard[b].add(key(s, rf[i]));
  }
  const actY = per(), ownY = per(), nY = Array.from({ length: nb }, () => new Map());
  for (let i = lower(t - 86400), e = lower(t - 82800); i < e; i++) {
    const b = band[i], s = sid[i], f = Math.floor(sq[i] / 100);
    actY[b].add(s); ownY[b].add(key(s, rf[i]));
    let m = nY[b].get(f); if (!m) nY[b].set(f, (m = new Set())); m.add(s);
  }
  const card = cardsFor(Math.floor(T / DAY) * DAY);
  const X = [], base = [], meta = [];
  for (let b = 0; b < nb; b++) {
    const Ns = [...next[b].keys()];
    if (Ns.length < 20 || recv[b].size < 20) continue;
    const pops = [
      Ns.filter((s) => l15[b].has(s)),
      Ns.filter((s) => l10[b].has(s) && !early.has(s)),
      Ns.filter((s) => !(lastSeen[s] >= t - 3600)),
      Ns.filter((s) => !(lastSeen[s] >= t - 86400)),
    ];
    const bandName = B.NOW_BANDS[b];
    const db = doc.bands[bandName];
    pops.forEach((pop, k) => {
      for (const s of sample(pop, PER)) {
        const g = next[b].get(s), f = Math.floor(g / 100);
        const square = B.fieldCode(f) + String(g % 100).padStart(2, "0");
        const fig = card.get(s)?.[b];
        // As a program sends it: the card's figure, which the server rounds to a whole dB; none without one.
        const has = fig !== undefined && !Number.isNaN(fig);
        const offset = has ? Math.round(Math.max(-R.MAX_OFFSET, Math.min(R.MAX_OFFSET, fig))) || 0 : "none";
        const got = R.reachRows(doc, bandName, square, offset);
        // n60 and n15 of the sender's field, and its senders yesterday, for the baseline.
        let n60 = 0, n15 = 0;
        for (let i = 0; i < db.senders.length; i += 3) if (db.senders[i] === f) [n60, n15] = [db.senders[i + 1], db.senders[i + 2]];
        const nYf = nY[b].get(f)?.size ?? 0, ins60 = in60[b].has(key(s, f)) ? 1 : 0, ins15 = in15[b].has(key(s, f)) ? 1 : 0, act = actY[b].has(s) ? 1 : 0;
        for (const row of got) {
          const to = B.fieldIndex(row.field), x = row.x;
          const a60 = x[0], a15 = x[1], aY = x[6];
          X.push(...x);
          base.push(
            (a60 - (own60[b].has(key(s, to)) ? 1 : 0)) / Math.max(1, n60 - ins60),
            (a15 - (own15[b].has(key(s, to)) ? 1 : 0)) / Math.max(1, n15 - ins15),
            (aY - (ownY[b].has(key(s, to)) ? 1 : 0)) / Math.max(1, nYf - act),
          );
          meta.push(T / Q, b, k, s, to, heard[b].has(key(s, to)) ? 1 : 0, has ? 1 : 0, g);
        }
      }
    });
    // What was checked is what runs: the field model's row is the offset model's without its last two.
    const any = next[b].entries().next().value;
    if (any) {
      const sqr = B.fieldCode(Math.floor(any[1] / 100)) + String(any[1] % 100).padStart(2, "0");
      const a = R.reachRows(doc, bandName, sqr, null), c = R.reachRows(doc, bandName, sqr, "none");
      a.forEach((r, i) => { if (r.x.length !== NFF || r.x.some((v, j) => v !== c[i].x[j])) throw new Error("field row is not the offset row's prefix"); });
    }
  }
  writeSync(fx, new Uint8Array(new Float32Array(X).buffer));
  writeSync(fb, new Uint8Array(new Float32Array(base).buffer));
  writeSync(fm, new Uint8Array(new Int32Array(meta).buffer));
  rows += meta.length / 8;
  if (X.length !== (meta.length / 8) * NF) throw new Error("row length");
  console.log(new Date(T).toISOString(), "rows", meta.length / 8, "total", rows, `${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
closeSync(fx); closeSync(fb); closeSync(fm);
console.log("issue times", Ts.length, "skipped (not measured or yesterday not held)", skipped, "rows", rows);

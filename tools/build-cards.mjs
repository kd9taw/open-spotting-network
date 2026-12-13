// The station report card's offline core (decisions 161 and 170), on src/station-model.ts.
// It prints totals, shares and timings only: no callsign or locator is ever printed, and the
// hour tables it writes stay private (they hold callsigns).
//
//   node tools/build-cards.mjs pairs <YYYY-MM-DD> [capture dir=data/capture] [pairs dir=data/pairs, data/pairs-study with --study] [--study]
//     Builds the day's hour tables, <pairs>/<mode>/<day>/<HH>.bin.gz, FT8 and FT4. Capture files
//     are named by the millisecond they were stored; an hour is closed GRACE (10 minutes) after
//     it ends, and reports stored later are counted as late. --study builds them as the
//     capability study did, to reproduce it: a station is the upper-cased call's longest part
//     between slashes (a skimmer's "-1" kept, so a hyphen is allowed), any whole dB is kept, and
//     an hour is closed 60 minutes after it ends.
//   node tools/build-cards.mjs check <mode> <fit from> <fit to> <judge from> <judge to> [pairs dir=data/pairs]
//     Times are UTC hours, 2026-12-05T00, each window running up to its "to" hour. Fits the
//     offsets on the fit window and runs decision 170's daily checks against the judge window:
//     the next-day error cut; ± measured between the two halves of the fit window and its
//     coverage judged from the second half to the judge window; the direction patterns and the
//     day-night differences that held. Prints one JSON object, the shape of the daily proof.
//   node tools/build-cards.mjs study <mode> <fit from> <fit to> <judge from> <judge to> [pairs dir=data/pairs]
//     The fit and the next-day error cut alone: the figures the capability study published.
//   node tools/build-cards.mjs day <YYYY-MM-DD> [capture dir] [pairs dir]
//     The daily run: the day's hour tables, then for each mode the checks of the 168 hours
//     before the day against the day itself. Each run's own judged items are kept in
//     <pairs>/runs/<mode>/<day>.json; a check with too few judged pools the runs before it.
//   Direction and day-night need 100 judged, coverage 250 (the owner, 2026-12-13): a check
//   short of it is withheld, "too few to judge".
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";

// src/ imports without extensions, as the Worker's bundler allows. Let Node find the .ts files.
register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const M = await import("../src/station-model.ts");

const GRACE_MS = 10 * 60_000;
/** The capability study's station rule: upper case, then the longest part between slashes, the first on a tie. */
const studyIdentity = (call) => call.toUpperCase().split("/").reduce((a, b) => (b.length > a.length ? b : a));
/** The study's stations may keep a hyphen; production's may not. */
const STUDY_CALL = /^[A-Z0-9/-]+$/;
const t0 = performance.now();
const stamp = () => ({ seconds: Math.round((performance.now() - t0) / 100) / 10, peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024) });

const dayOf = (hour) => new Date(hour * 1000).toISOString().slice(0, 10);
const hourPath = (dir, mode, hour) => `${dir}/${mode}/${dayOf(hour)}/${new Date(hour * 1000).toISOString().slice(11, 13)}.bin.gz`;
const parseHour = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(s ?? "")) throw new Error(`not a UTC hour: ${s}`);
  return Date.parse(`${s}:00:00Z`) / 1000;
};

/** Builds one UTC day's hour tables from the capture. Returns aggregate counts. */
export function buildPairs(day, captureDir = "data/capture", pairsDir, study = false) {
  pairsDir ??= study ? "data/pairs-study" : "data/pairs"; // a study build never overwrites production's tables
  const start = Date.parse(`${day}T00:00:00Z`), end = start + 86_400_000;
  const grace = study ? 60 * 60_000 : GRACE_MS, early = study ? 60 * 60_000 : 5 * 60_000;
  const files = readdirSync(captureDir)
    .filter((f) => /^\d+\.gz$/.test(f))
    .map((f) => ({ f, at: Number(f.slice(0, -3)) }))
    .filter(({ at }) => at >= start - early && at < end + grace)
    .sort((a, b) => a.at - b.at);
  const open = new Map(); // hour (unix s) -> { FT8: HourBuilder, FT4: HourBuilder }
  const out = { day, files: files.length, rows: 0, used: 0, late: 0, notObject: 0, refused: { call: 0, db: 0 }, hours: 0, pairHours: { FT8: 0, FT4: 0 }, bytes: { FT8: 0, FT4: 0 } };
  const closed = new Set();
  const close = (hour) => {
    for (const [mode, b] of Object.entries(open.get(hour))) {
      const t = b.table();
      const path = hourPath(pairsDir, mode, hour);
      mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      const gz = gzipSync(M.encodeHour(t));
      writeFileSync(path, gz);
      out.pairHours[mode] += t.band.length;
      out.refused.call += b.refused.call;
      out.refused.db += b.refused.db;
      out.bytes[mode] += gz.length;
    }
    open.delete(hour);
    closed.add(hour);
    out.hours++;
  };
  for (const { f, at } of files) {
    for (const hour of [...open.keys()]) if (at >= (hour + 3600) * 1000 + grace) close(hour);
    for (const line of gunzipSync(readFileSync(`${captureDir}/${f}`)).toString().split("\n")) {
      if (!line) continue;
      let s;
      try {
        s = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof s !== "object" || s === null || Array.isArray(s)) {
        out.notObject++;
        continue;
      }
      if (!(s.rxTime * 1000 >= start && s.rxTime * 1000 < end)) continue;
      out.rows++;
      const hour = Math.floor(s.rxTime / 3600) * 3600;
      if (closed.has(hour)) {
        out.late++;
        continue;
      }
      let b = open.get(hour);
      if (!b) open.set(hour, (b = Object.fromEntries(M.MODES.map((m) => [m, new M.HourBuilder(hour, m, ...(study ? [studyIdentity, Infinity, STUDY_CALL] : []))]))));
      if (b[s.mode]?.add(s)) out.used++;
    }
  }
  for (const hour of [...open.keys()].sort()) close(hour);
  return out;
}

/** The hours of [from, to) for one mode, read from the hour tables one at a time. Missing hours are skipped. */
const hoursOf = (pairsDir, mode, from, to) => (visit) => {
  for (let h = from; h < to; h += 3600) {
    const path = hourPath(pairsDir, mode, h);
    if (existsSync(path)) visit(M.decodeHour(gunzipSync(readFileSync(path))));
  }
};

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
/** Station-bands with 50+ pair-hours: how many, the spread (population sd) and the 5% and 95% points of their offsets. */
function spread(values, counts) {
  const v = [];
  for (let k = 0; k < values.length; k++) if (counts[k] >= M.MINIMUMS.sending) v.push(values[k]);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
  v.sort((a, b) => a - b);
  return { stationBands: v.length, sd: Number(sd.toFixed(3)), p5: Number(quantile(v, 0.05).toFixed(2)), p95: Number(quantile(v, 0.95).toFixed(2)) };
}
/**
 * Figures as a card would compare them, against the band's middle station (its median over
 * station-bands with 50+ pair-hours), laid out on `calls` so two fits line up.
 */
function figures(model, which, calls) {
  const values = which === "sending" ? model.sending : model.hearing, counts = which === "sending" ? model.sendingN : model.hearingN;
  const NB = M.BANDS.length, mid = [];
  for (let b = 0; b < NB; b++) {
    const v = [];
    for (let k = b; k < values.length; k += NB) if (counts[k] >= M.MINIMUMS.sending) v.push(values[k]);
    v.sort((a, c) => a - c);
    mid.push(v.length ? v[Math.floor(v.length / 2)] : 0);
  }
  const value = new Float64Array(calls.length * NB), n = new Uint32Array(calls.length * NB);
  calls.forEach((c, i) => {
    const j = model.index.get(c);
    if (j === undefined) return;
    for (let b = 0; b < NB; b++) (value[i * NB + b] = values[j * NB + b] - mid[b]), (n[i * NB + b] = counts[j * NB + b]);
  });
  return { value, n };
}
const round = (c) => ({ ...c, figure: c.figure === null ? null : Number(c.figure.toFixed(6)) });

/** The fit on [fitFrom, fitTo) and its next-day error on [judgeFrom, judgeTo): the figures the capability study published. */
function fitAndJudge(mode, fitFrom, fitTo, judgeFrom, judgeTo, pairsDir) {
  const fitted = M.fit(hoursOf(pairsDir, mode, fitFrom, fitTo));
  const later = hoursOf(pairsDir, mode, judgeFrom, judgeTo);
  const j = M.judge(later, fitted);
  const summary = {
    mode,
    fit: [new Date(fitFrom * 1000).toISOString(), new Date(fitTo * 1000).toISOString()],
    judged: [new Date(judgeFrom * 1000).toISOString(), new Date(judgeTo * 1000).toISOString()],
    stations: fitted.calls.length,
    sending: spread(fitted.sending, fitted.sendingN),
    hearing: spread(fitted.hearing, fitted.hearingN),
    nextDay: { ...round(M.checkNextDay(j)), before: Number((j.before / j.rows).toFixed(3)), after: Number((j.after / j.rows).toFixed(3)), senders: j.senders },
  };
  return { fitted, later, summary };
}
export const study = (mode, fitFrom, fitTo, judgeFrom, judgeTo, pairsDir = "data/pairs") => ({ ...fitAndJudge(mode, fitFrom, fitTo, judgeFrom, judgeTo, pairsDir).summary, run: stamp() });

/** A check with its minimum of judged items, from one run alone. */
const alone = (c, which) => M.pooled(c, [], M.MIN_JUDGED[which], M.PASSES[which]);
/** The judged items of a run's checks, as they are kept. */
const tallies = (k) => ({
  direction: { held: k.direction.held, n: k.direction.n },
  dayNight: { held: k.dayNight.held, n: k.dayNight.n },
  coverage: Object.fromEntries(["sending", "hearing"].map((w) => [w, { held: k.coverage[w].held, n: k.coverage[w].n }])),
});
const isTally = (t) => typeof t?.held === "number" && typeof t?.n === "number";
/** A kept run's items, or null for a file that is truncated or not a run's tallies. */
function readRun(path) {
  try {
    const t = JSON.parse(readFileSync(path, "utf8"));
    return [t?.direction, t?.dayNight, t?.coverage?.sending, t?.coverage?.hearing].every(isTally) ? t : null;
  } catch {
    return null;
  }
}
/**
 * Keeps a daily run's own judged items in <runs>/<mode>/<day>.json and returns its checks with
 * their minimums applied, pooling the runs before the day (most recent first) where short. A
 * kept run that cannot be read is skipped and counted (`unreadable`).
 */
export function poolRuns(runsDir, mode, day, today) {
  const dir = `${runsDir}/${mode}`;
  mkdirSync(dir, { recursive: true });
  const read = readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < day)
    .sort()
    .reverse()
    .slice(0, M.POOL_RUNS - 1)
    .map((f) => readRun(`${dir}/${f}`));
  const earlier = read.filter((t) => t !== null);
  writeFileSync(`${dir}/${day}.json`, JSON.stringify(today));
  const pool = (which, get) => round(M.pooled(get(today), earlier.map(get), M.MIN_JUDGED[which], M.PASSES[which]));
  return {
    unreadable: read.length - earlier.length,
    direction: pool("direction", (t) => t.direction),
    dayNight: pool("dayNight", (t) => t.dayNight),
    coverage: Object.fromEntries(["sending", "hearing"].map((w) => [w, pool("coverage", (t) => t.coverage[w])])),
  };
}

/** Decision 170's daily checks for one mode: offsets fitted on [fitFrom, fitTo), judged on [judgeFrom, judgeTo). */
export function check(mode, fitFrom, fitTo, judgeFrom, judgeTo, pairsDir = "data/pairs") {
  const { fitted, later, summary } = fitAndJudge(mode, fitFrom, fitTo, judgeFrom, judgeTo, pairsDir);
  const { nextDay, ...rest } = summary;
  const fitP = M.profiles(hoursOf(pairsDir, mode, fitFrom, fitTo), fitted);
  const judgeP = M.profiles(later, fitted, { sectorMin: 30 });
  const half = fitFrom + Math.round((fitTo - fitFrom) / 7200) * 3600;
  const a = M.fit(hoursOf(pairsDir, mode, fitFrom, half)), b = M.fit(hoursOf(pairsDir, mode, half, fitTo)), c = M.fit(later);
  const calls = [...new Set([...a.calls, ...b.calls, ...c.calls])];
  const coverage = {};
  for (const which of ["sending", "hearing"]) {
    const [fa, fb, fc] = [a, b, c].map((m) => figures(m, which, calls));
    const pm = M.measurePlusMinus(fa, fb);
    coverage[which] = { plusMinus: Object.fromEntries(M.PM_CLASSES.map((cl, i) => [`${cl}+`, pm[i] === null ? null : Number(pm[i].toFixed(2))])), ...round(alone(M.checkCoverage(fb, fc, pm), "coverage")) };
  }
  return {
    ...rest,
    checks: { nextDay, coverage, direction: round(alone(M.checkDirection(fitP.sector, judgeP.sector), "direction")), dayNight: round(alone(M.checkDayNight(fitP.dayNight, judgeP.dayNight), "dayNight")) },
    floors: M.FLOORS,
    run: stamp(),
  };
}

/** One mode's daily run: the checks of the 168 hours before the day against the day, thin checks pooled. */
export function dailyCheck(mode, day, pairsDir = "data/pairs") {
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  const r = check(mode, start - 168 * 3600, start, start, start + 86400, pairsDir);
  const p = poolRuns(`${pairsDir}/runs`, mode, day, tallies(r.checks));
  const coverage = Object.fromEntries(["sending", "hearing"].map((w) => [w, { plusMinus: r.checks.coverage[w].plusMinus, ...p.coverage[w] }]));
  return { ...r, checks: { ...r.checks, direction: p.direction, dayNight: p.dayNight, coverage }, unreadableRuns: p.unreadable };
}

/** Size on disk of a day's hour tables, by mode. */
function daySize(pairsDir, day) {
  return Object.fromEntries(M.MODES.map((m) => {
    const dir = `${pairsDir}/${m}/${day}`;
    return [m, existsSync(dir) ? readdirSync(dir).reduce((a, f) => a + statSync(`${dir}/${f}`).size, 0) : 0];
  }));
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "pairs") {
  const study = args.includes("--study");
  const [day, capture, pairs] = args.filter((a) => a !== "--study");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/build-cards.mjs pairs <YYYY-MM-DD> [capture dir] [pairs dir] [--study]");
  console.log(JSON.stringify({ ...buildPairs(day, capture, pairs, study), run: stamp() }));
} else if (cmd === "study") {
  const [mode, a, b, c, d, pairs] = args;
  if (!M.MODES.includes(mode)) throw new Error("usage: node tools/build-cards.mjs study <FT8|FT4> <fit from> <fit to> <judge from> <judge to> [pairs dir]");
  console.log(JSON.stringify(study(mode, parseHour(a), parseHour(b), parseHour(c), parseHour(d), pairs)));
} else if (cmd === "check") {
  const [mode, a, b, c, d, pairs] = args;
  if (!M.MODES.includes(mode)) throw new Error("usage: node tools/build-cards.mjs check <FT8|FT4> <fit from> <fit to> <judge from> <judge to> [pairs dir]");
  console.log(JSON.stringify(check(mode, parseHour(a), parseHour(b), parseHour(c), parseHour(d), pairs)));
} else if (cmd === "day") {
  const [day, capture, pairs = "data/pairs"] = args;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/build-cards.mjs day <YYYY-MM-DD> [capture dir] [pairs dir]");
  const built = buildPairs(day, capture, pairs);
  const out = { built, size: daySize(pairs, day), checks: M.MODES.map((m) => dailyCheck(m, day, pairs)) };
  console.log(JSON.stringify({ ...out, run: stamp() }));
} else if (cmd !== undefined) {
  throw new Error(`unknown command ${cmd}: pairs, study, check or day`);
}

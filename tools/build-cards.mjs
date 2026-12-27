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
//     coverage judged from the second half to the judge window, for sending, hearing and the
//     balance (sending less hearing); the direction patterns and the day-night differences that
//     held; the balance's mutual-pair check (decision 208): of the clear mutual pairs on the judge
//     window, the share the balances put the right way round. Prints one JSON object, the shape
//     of the daily proof.
//   node tools/build-cards.mjs study <mode> <fit from> <fit to> <judge from> <judge to> [pairs dir=data/pairs]
//     The fit and the next-day error cut alone: the figures the capability study published.
//   node tools/build-cards.mjs day <YYYY-MM-DD> [capture dir] [pairs dir]
//     The daily run: the day's hour tables, then for each mode the checks of the 168 hours
//     before the day against the day itself. Each run's own judged items are kept in
//     <pairs>/runs/<mode>/<day>.json; a check with too few judged pools the runs before it.
//   Direction and day-night need 100 judged, coverage 250 (the owner, 2026-12-13), the balance's
//   mutual-pair check 100: a check short of it is withheld, "too few to judge".
//   The daily run then writes the cards (train 2, src/card-build.ts): the offsets fitted on the
//   168 hours that end with the day, each part withheld where its check failed. Every shard,
//   <bucket>/cards/v1/<3 hex>.json.gz, all 4,096 of them, and <bucket>/cards/v1/meta.json (the
//   checks, no callsign); the area tables, <bucket>/areas/v1/<day>.json (no callsign);
//   <bucket>/cards/v1/frozen/<mode>.json, the offsets the server's 15-minute cron applies to
//   newcomers' spots, in src/frozen.ts's lines (private: it holds callsigns), with the result of
//   the provisional check: the cron's provisional figures as the run read them (cardsRun's
//   `provisional`) against the day's own, by receivers (2.5 dB at 10-29, 2.0 dB at 30+, 100
//   judged, pooled as the other checks; their items kept in the run's file under <pairs>/runs);
//   the early figures' check (src/card-build.ts, earlyCheck; FT8 only): the figures of the run 7
//   days before against this run's, their cases kept in the run's file, their results in the
//   frozen file and, beside the modes, in the meta file;
//   and the day's figures by station, <pairs>/figures/<mode>/<day>.json.gz (private: those over their
//   minimums for the WSPR check, and those the cards showed for the weekly series' history; and
//   the FT8 early figures, shown or held back, which the run 7 days later judges). --withheld names a file of callsigns removed on request, one a line: their cards
//   are withheld and their figures still count in their areas (decision 170 (6)).
//   node tools/build-cards.mjs day <YYYY-MM-DD> [capture dir] [pairs dir] [bucket dir=data/bucket] [--withheld <file>]
//   node tools/build-cards.mjs wspr-check <YYYY-MM-DD> [wspr dir=data/wspr] [pairs dir=data/pairs] [bucket dir=data/bucket]
//     The WSPR hearing check (the owner, 2026-12-13), run monthly: the day's FT8 hearing figures
//     against the per-receiver WSPR summaries of the same 7 days,
//     <wspr>/stations/<YYYY-MM>/<day>.receivers.tsv.gz. Written to its own file,
//     <bucket>/cards/v1/wspr-check.json, labelled CC BY-NC 4.0 (decision 172: figures derived
//     from wspr.live), and never into a card.
//   node tools/build-cards.mjs rbn-check <YYYY-MM-DD> [rbn dir=data/rbn] [pairs dir=data/pairs] [bucket dir=data/bucket]
//     The RBN station check (DRAFT), run monthly like the WSPR check: the day's FT8 hearing and
//     sending figures against the RBN summaries of the same 7 days (tools/rbn-summaries.mjs),
//     <rbn>/stations/<YYYY-MM>/<day>.{receivers,senders}.tsv.gz. Written to its own file,
//     <bucket>/cards/v1/rbn-check.json, with RBN's credit and no licence claimed, and never
//     into a card. The daily run makes it only while its RBN_CHECK switch is on.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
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
const B = await import("../src/card-build.ts");
const S = await import("../src/card-shape.ts");
const { readRbnTsv } = await import("./rbn-summaries.mjs");
const F = await import("../src/frozen.ts");
/** The modes a run builds, for tools/cards-daily.mjs. */
export const MODES = M.MODES;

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
  // None yet, as on the first day's run, when the week before it is empty.
  if (!v.length) return { stationBands: 0, sd: null, p5: null, p95: null };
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
/** The balance as a card shows it, sending less hearing, its pair-hours the fewer of the two: on `calls`, as figures(). */
function balanceFigures(model, calls) {
  const s = figures(model, "sending", calls), h = figures(model, "hearing", calls);
  return { value: s.value.map((v, k) => v - h.value[k]), n: s.n.map((v, k) => Math.min(v, h.n[k])) };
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
  balance: { held: k.balance.held, n: k.balance.n },
  coverage: Object.fromEntries(["sending", "hearing", "balance"].map((w) => [w, { held: k.coverage[w].held, n: k.coverage[w].n }])),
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
  // A run kept before the balance had its checks pools for the others only.
  const pool = (which, get) => round(M.pooled(get(today), earlier.map(get).filter(isTally), M.MIN_JUDGED[which], M.PASSES[which]));
  return {
    unreadable: read.length - earlier.length,
    direction: pool("direction", (t) => t.direction),
    dayNight: pool("dayNight", (t) => t.dayNight),
    balance: pool("balance", (t) => t.balance),
    coverage: Object.fromEntries(["sending", "hearing", "balance"].map((w) => [w, pool("coverage", (t) => t.coverage[w])])),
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
  for (const which of ["sending", "hearing", "balance"]) {
    const [fa, fb, fc] = [a, b, c].map((m) => (which === "balance" ? balanceFigures(m, calls) : figures(m, which, calls)));
    const pm = M.measurePlusMinus(fa, fb);
    coverage[which] = { plusMinus: Object.fromEntries(M.PM_CLASSES.map((cl, i) => [`${cl}+`, pm[i] === null ? null : Number(pm[i].toFixed(2))])), ...round(alone(M.checkCoverage(fb, fc, pm), "coverage")) };
  }
  // The at-other-end line: fitted on the fit window, judged on the day after (the design's section 3).
  const fittedLine = B.fitAtOtherEnd(hoursOf(pairsDir, mode, fitFrom, fitTo), fitted);
  const line = fittedLine && B.judgeAtOtherEnd(later, fitted, fittedLine);
  const atOtherEnd = line ? line.check : { figure: null, n: 0, pass: false, before: null, after: null, why: S.TEXT.tooFew };
  return {
    ...rest,
    checks: {
      nextDay, coverage, direction: round(alone(M.checkDirection(fitP.sector, judgeP.sector), "direction")), dayNight: round(alone(M.checkDayNight(fitP.dayNight, judgeP.dayNight), "dayNight")),
      balance: round(alone(B.checkBalance(later, fitted), "balance")), atOtherEnd,
    },
    floors: M.FLOORS,
    atOtherEndLine: line ? line.line : null,
    run: stamp(),
  };
}

/** One mode's daily run: the checks of the 168 hours before the day against the day, thin checks pooled. */
export function dailyCheck(mode, day, pairsDir = "data/pairs") {
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  const r = check(mode, start - 168 * 3600, start, start, start + 86400, pairsDir);
  const p = poolRuns(`${pairsDir}/runs`, mode, day, tallies(r.checks));
  const coverage = Object.fromEntries(["sending", "hearing", "balance"].map((w) => [w, { plusMinus: r.checks.coverage[w].plusMinus, ...p.coverage[w] }]));
  return { ...r, checks: { ...r.checks, direction: p.direction, dayNight: p.dayNight, balance: p.balance, coverage }, unreadableRuns: p.unreadable };
}

/** The kept run files of up to 6 runs before the day, newest first, parsed; one that cannot be read is skipped. */
function earlierRuns(runsDir, mode, day) {
  const dir = `${runsDir}/${mode}`;
  mkdirSync(dir, { recursive: true });
  return readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < day)
    .sort()
    .reverse()
    .slice(0, M.POOL_RUNS - 1)
    .map((f) => readObject(`${dir}/${f}`))
    .filter((t) => t !== null);
}
function readObject(path) {
  try {
    const t = JSON.parse(readFileSync(path, "utf8"));
    return t !== null && typeof t === "object" ? t : null;
  } catch {
    return null;
  }
}
/** Adds a run's items to its own file, beside those already there. */
function keepItems(runsDir, mode, day, items) {
  const path = `${runsDir}/${mode}/${day}.json`;
  writeFileSync(path, JSON.stringify({ ...(existsSync(path) ? readObject(path) : null), ...items }));
}
const isCases = (t) => [t?.sum, t?.inside, t?.n].every((x) => typeof x === "number");
/** The early figures' judged cases of the runs before the day, newest first: a run without them is left out. */
const earlyRuns = (runsDir, mode, day) => earlierRuns(runsDir, mode, day).map((t) => t.early).filter((e) => [e?.firstDay?.[0], e?.firstDay?.[1], e?.daily?.[0], e?.daily?.[1]].every(isCases));

/**
 * Keeps a daily run's provisional items in <runs>/<mode>/<day>.json, beside its other judged
 * items, and returns the provisional check at 10-29 and at 30+ receivers, pooling the runs
 * before the day (most recent first, 6 at most) where short, as poolRuns does. A kept run that
 * cannot be read is skipped; one with no provisional items counts none.
 */
export function poolProvisional(runsDir, mode, day, today) {
  const items = (t, k) => {
    const x = t.provisional?.[k];
    return typeof x?.sum === "number" && typeof x?.n === "number" ? x : { sum: 0, n: 0 };
  };
  const earlier = earlierRuns(runsDir, mode, day);
  keepItems(runsDir, mode, day, { provisional: today });
  return [0, 1].map((k) => B.provisionalCheck(today[k], earlier.map((t) => items(t, k)), B.PROVISIONAL_FLOORS[k]));
}

const daysBefore = (day, k) => new Date(Date.parse(`${day}T00:00:00Z`) - k * 86_400_000).toISOString().slice(0, 10);
const figuresPath = (pairsDir, mode, day) => `${pairsDir}/figures/${mode}/${day}.json.gz`;
/** A run's figures by station, or null where that run is missing or unreadable. */
function readFigures(pairsDir, mode, day) {
  try {
    return JSON.parse(gunzipSync(readFileSync(figuresPath(pairsDir, mode, day))).toString());
  } catch {
    return null;
  }
}
const writeFile = (path, data) => (mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true }), writeFileSync(path, data));

/**
 * The day's cards from the 168 hours that end with it, each mode's parts held back by its
 * daily checks (`daily`, dailyCheck's results). Writes every shard, the meta file, the area
 * tables and the day's figures; returns counts only.
 */
export function cardsRun(day, { pairsDir = "data/pairs", bucketDir = "data/bucket", withheld = [], daily = [], set, provisional = null } = {}) {
  const end = Date.parse(`${day}T00:00:00Z`) / 1000 + 86400;
  set ??= String(end); // the run's folder under cards/v1/ (src/card-shape.ts)
  const modes = M.MODES.map((mode) => {
    const d = daily.find((x) => x.mode === mode);
    const c = d?.checks;
    const at = c?.atOtherEnd;
    return {
      mode,
      hours: hoursOf(pairsDir, mode, end - 168 * 3600, end),
      checks: c ? { nextDay: c.nextDay, coverage: c.coverage, direction: c.direction, dayNight: c.dayNight, balance: c.balance } : null,
      atOtherEnd: at?.pass ? d.atOtherEndLine : null,
      atOtherEndWhy: !at ? S.TEXT.unchecked : at.pass ? undefined : at.why === S.TEXT.tooFew ? S.TEXT.tooFew : S.TEXT.failed,
      // A week apart, newest first, up to 25 earlier weeks.
      history: Array.from({ length: 25 }, (_, k) => readFigures(pairsDir, mode, daysBefore(day, 7 * (k + 1)))).filter((f) => f !== null),
      firstDay: provisional,
      earlyRuns: earlyRuns(`${pairsDir}/runs`, mode, day),
    };
  });
  const built = B.buildCards(modes, { asOf: end, withheld });
  // The provisional check (the design's section 4): the cron's figures as the run read them
  // (`provisional`, cards/v1/provisional.json) against this run's, its result in each mode's
  // frozen file, where the cron reads it.
  const provisionalChecks = {};
  for (const [mode, f] of Object.entries(built.frozen)) {
    const checks = poolProvisional(`${pairsDir}/runs`, mode, day, B.judgeProvisional(provisional, mode, built.figures[mode].figures, end - 86400));
    f.provisionalHeld = checks.map((c) => (c.pass ? null : (c.why ?? S.TEXT.failed)));
    provisionalChecks[mode] = checks;
  }
  for (const [mode, e] of Object.entries(built.early)) keepItems(`${pairsDir}/runs`, mode, day, { early: e.tallies });
  for (const [mode, f] of Object.entries(built.figures)) writeFile(figuresPath(pairsDir, mode, day), gzipSync(JSON.stringify(f)));
  const v1 = `${bucketDir}/cards/v1`;
  for (const [shard, doc] of built.shards) writeFile(`${bucketDir}/${S.shardKey(set, shard)}`, gzipSync(JSON.stringify(doc)));
  writeFile(`${bucketDir}/areas/v1/${day}.json`, JSON.stringify({ v: 1, asOf: end, areas: built.areas }));
  // The offsets the 15-minute cron applies to newcomers (src/provisional.ts): private, as the hour tables are.
  for (const [mode, f] of Object.entries(built.frozen)) writeFile(`${bucketDir}/${S.frozenKey(mode)}`, F.frozenText(f));
  // Last: the meta file names the run in force (src/card-shape.ts). GET /v0/cards/check
  // publishes each mode's checks from it, the provisional check beside the others. The early
  // figures' are apart from the modes: src/cards.ts adds them to theirs.
  const meta = {
    v: 1,
    asOf: end,
    set,
    modes: Object.fromEntries(
      daily.map((d) => {
        const p = provisionalChecks[d.mode];
        if (!p) return [d.mode, { fit: d.fit, judged: d.judged, checks: d.checks, floors: d.floors }];
        const checks = { ...d.checks, provisional: { "10-29": p[0], "30+": p[1] } };
        return [d.mode, { fit: d.fit, judged: d.judged, checks, floors: { ...d.floors, provisional: [...B.PROVISIONAL_FLOORS] } }];
      }),
    ),
    early: Object.fromEntries(Object.entries(built.early).map(([mode, e]) => [mode, { checks: e.checks, floors: B.EARLY_FLOORS }])),
  };
  writeFile(`${bucketDir}/${S.META_KEY}`, JSON.stringify(meta));
  return { ...built.counts, shards: built.shards.size, areas: built.areas.length, dir: `${v1}/${set}`, provisional: provisionalChecks, early: built.early[S.EARLY.mode].checks };
}

/** The monthly WSPR hearing check: the day's FT8 hearing figures against the WSPR receivers of the same 7 days. Writes its own file; returns it. */
export function wsprCheck(day, { wsprDir = "data/wspr", pairsDir = "data/pairs", bucketDir = "data/bucket" } = {}) {
  const figures = readFigures(pairsDir, "FT8", day);
  if (!figures) throw new Error(`no FT8 figures for ${day}: run the day first`);
  const hearing = new Map();
  for (const [call, bands] of Object.entries(figures.figures)) for (const [band, [, h]] of Object.entries(bands)) if (h !== null) hearing.set(`${call}|${band}`, h);
  const days = Array.from({ length: 7 }, (_, k) => daysBefore(day, 6 - k));
  const rows = [];
  let missing = 0;
  for (const d of days) {
    const path = `${wsprDir}/stations/${d.slice(0, 7)}/${d}.receivers.tsv.gz`;
    if (!existsSync(path)) {
      missing++;
      continue;
    }
    const [head, ...lines] = gunzipSync(readFileSync(path)).toString().split("\n");
    const col = Object.fromEntries(head.split("\t").map((c, i) => [c, i]));
    for (const line of lines) {
      if (!line) continue;
      const f = line.split("\t");
      rows.push({ day: f[col.day], band: Number(f[col.band]), call: f[col.rx_sign] ?? "", loc4: f[col.rx_loc4] ?? "", txf: f[col.txf], n: Number(f[col.n]), senders: Number(f[col.senders]), snrPerDbm: Number(f[col.snr_per_dbm_med]) });
    }
  }
  const out = B.wsprHearingCheck(rows.filter((r) => Number.isFinite(r.snrPerDbm) && Number.isFinite(r.senders)), hearing, { from: days[0], to: day });
  writeFile(`${bucketDir}/${S.WSPR_KEY}`, JSON.stringify(out));
  return { ...out, missingDays: missing };
}

/** The monthly RBN station check: the day's FT8 figures against the RBN summaries of the same 7 days. Writes its own file; returns it. */
export function rbnCheck(day, { rbnDir = "data/rbn", pairsDir = "data/pairs", bucketDir = "data/bucket" } = {}) {
  const figures = readFigures(pairsDir, "FT8", day);
  if (!figures) throw new Error(`no FT8 figures for ${day}: run the day first`);
  const ft8 = { sending: new Map(), hearing: new Map() };
  for (const [call, bands] of Object.entries(figures.figures))
    for (const [band, [s, h]] of Object.entries(bands)) {
      if (s !== null) ft8.sending.set(`${call}|${band}`, s);
      if (h !== null) ft8.hearing.set(`${call}|${band}`, h);
    }
  const days = Array.from({ length: 7 }, (_, k) => daysBefore(day, 6 - k));
  const rows = { receivers: [], senders: [] };
  let missing = 0;
  for (const d of days)
    for (const side of ["receivers", "senders"]) {
      const path = `${rbnDir}/stations/${d.slice(0, 7)}/${d}.${side}.tsv.gz`;
      if (existsSync(path)) rows[side].push(...readRbnTsv(side, gunzipSync(readFileSync(path)).toString()));
      else missing++;
    }
  const out = B.rbnStationCheck(rows.receivers, rows.senders, ft8, { from: days[0], to: day });
  writeFile(`${bucketDir}/${S.RBN_KEY}`, JSON.stringify(out));
  return { ...out, missingFiles: missing };
}

/** Size on disk of a day's hour tables, by mode. */
function daySize(pairsDir, day) {
  return Object.fromEntries(M.MODES.map((m) => {
    const dir = `${pairsDir}/${m}/${day}`;
    return [m, existsSync(dir) ? readdirSync(dir).reduce((a, f) => a + statSync(`${dir}/${f}`).size, 0) : 0];
  }));
}

// Run from the command line only: tools/cards-daily.mjs imports the functions above.
const [cmd, ...args] = import.meta.url === pathToFileURL(process.argv[1] ?? "").href ? process.argv.slice(2) : [];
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
  const w = args.indexOf("--withheld");
  const listed = w < 0 ? null : args[w + 1];
  if (w >= 0 && !listed) throw new Error("--withheld needs a file");
  const [day, capture, pairs = "data/pairs", bucket = "data/bucket"] = w < 0 ? args : [...args.slice(0, w), ...args.slice(w + 2)];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/build-cards.mjs day <YYYY-MM-DD> [capture dir] [pairs dir] [bucket dir] [--withheld <file>]");
  const withheld = listed ? readFileSync(listed, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const built = buildPairs(day, capture, pairs);
  const checks = M.MODES.map((m) => dailyCheck(m, day, pairs));
  const cards = cardsRun(day, { pairsDir: pairs, bucketDir: bucket, withheld, daily: checks });
  // The at-other-end line's coefficients are in the shards; printed are the checks alone.
  const out = { built, size: daySize(pairs, day), checks: checks.map(({ atOtherEndLine, ...c }) => c), cards };
  console.log(JSON.stringify({ ...out, run: stamp() }));
} else if (cmd === "wspr-check") {
  const [day, wspr, pairs, bucket] = args;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/build-cards.mjs wspr-check <YYYY-MM-DD> [wspr dir] [pairs dir] [bucket dir]");
  console.log(JSON.stringify({ ...wsprCheck(day, { wsprDir: wspr, pairsDir: pairs, bucketDir: bucket }), run: stamp() }));
} else if (cmd === "rbn-check") {
  const [day, rbn, pairs, bucket] = args;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/build-cards.mjs rbn-check <YYYY-MM-DD> [rbn dir] [pairs dir] [bucket dir]");
  console.log(JSON.stringify({ ...rbnCheck(day, { rbnDir: rbn, pairsDir: pairs, bucketDir: bucket }), run: stamp() }));
} else if (cmd !== undefined) {
  throw new Error(`unknown command ${cmd}: pairs, study, check, day, wspr-check or rbn-check`);
}

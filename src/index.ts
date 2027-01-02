import { bandsNow, refreshBands, type Model } from "./bands-now";
import bandsModel from "./bands-model.json";
import { DXCC_CRON, REBUILD_CRON, dxccNext, rebuildDxcc, refreshDxcc } from "./dxcc-next";
import type { DxModel } from "./dxcc";
import { dxccHeard } from "./dxcc-heard";
import { reachModels, reachRoute, type ReachModel, type ReachModels } from "./reach";
import { ATTRIBUTION, MAX_BODY_BYTES, PUBLIC, isCall, parseContact, readCapped, type Refusal } from "./intake";
import { SCORED_BANDS, SCORED_MODES } from "./score-curves";
import { INPUTS_WAIT_MS } from "./score-inputs";
import { FLOOR } from "./stats";
import { decodesOf, decodesPageOf, heardCountsRoute, heardStorageOf, heardHistoryRoute, heardRoute, historyPartOf, liveStatusOf, pastCallsCount, pastCallsOf, pastCallsPageOf, setHistoryAsideOf, setLiveAsideOf, uploadCountsOf } from "./heard-object";
import { cardRoute, isCardPath, isStationCardPath } from "./cards";
import { runProvisional } from "./provisional";
import { timingId, timingRecord } from "./timing";
import { startJobs } from "./jobs";
import { DAILY_CRON, fingerprintIssued } from "./issued";
import { copyRoute } from "./copy";
import { FRONT_CRON } from "./front-page";
import { bandsWorld } from "./bands-world";
import { refreshSpace, spaceNow } from "./space";
import { bandsDays, refreshDays } from "./bands-days";

export { FeedBridge } from "./feed-bridge";
export { Outcomes } from "./outcomes";
export { Heard } from "./heard-object";

const HOUR_MS = 3600_000;
/** The calls made for the website's front page, which reads the whole world at once (src/front-page.ts). */
const FRONT: Record<string, typeof bandsWorld> = { "/v0/bands/world": bandsWorld, "/v0/space": spaceNow, "/v0/bands/days": bandsDays };
// GET /v0/reach's trees, some 7.5 MB of heap once parsed: loaded by the first request that needs
// them and kept in the isolate, never at load, since every isolate loads this module, the cron's
// and each Durable Object's included. Checked as they load: a model whose features are not the
// code's fails every reach request (test/reach.test.ts checks the shipped ones).
// A failed load is not kept, so the next request tries again.
let reach: Promise<ReachModels> | undefined;
const reachTrees = () =>
  (reach ??= Promise.all([import("./reach-model.json"), import("./reach-offset-model.json")])
    .then(([field, offset]) => reachModels(field.default as ReachModel, offset.default as ReachModel))
    .catch((e: unknown) => {
      reach = undefined;
      throw e;
    }));

// The reduced forecasts' trees, read only when yesterday's windows are missing (after an outage or
// a cold start): gzipped Data modules (wrangler.jsonc's rules), unpacked on use. /v0/reach's are then kept.
const unpacked = async <M>(file: Promise<{ default: ArrayBuffer }>) =>
  new Response(new Blob([(await file).default]).stream().pipeThrough(new DecompressionStream("gzip"))).json<M>();
let reachReduced: Promise<ReachModels> | undefined;
const reachReducedTrees = () =>
  (reachReduced ??= Promise.all([unpacked<ReachModel>(import("./reach-reduced-model.json.gz")), unpacked<ReachModel>(import("./reach-offset-reduced-model.json.gz"))])
    .then(([field, offset]) => ({ ...reachModels(field, offset), reduced: true as const }))
    .catch((e: unknown) => {
      reachReduced = undefined;
      throw e;
    }));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = PUBLIC[url.pathname] ?? (isCardPath(url.pathname) ? "GET" : undefined);
    // The owner's routes get no CORS headers, so no web page can read them.
    if (!method) return route(request, env, url);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { "access-control-allow-origin": "*", "access-control-allow-methods": method, "access-control-allow-headers": "content-type", "access-control-max-age": "86400", ...(isStationCardPath(url.pathname) && { "x-robots-tag": "noindex" }) },
      });
    }
    const answer = await route(request, env, url);
    const out = new Response(answer.body, answer);
    out.headers.set("access-control-allow-origin", "*");
    // Search engines keep station report cards out, as the website does (decision 200). Set
    // here, on the way out, so a reply from the edge cache or a 304 carries it too.
    if (isStationCardPath(url.pathname)) out.headers.set("x-robots-tag", "noindex");
    // Most limits count by the clock hour, so a slot frees when the next hour starts; a route
    // whose limit frees sooner sets its own.
    if (out.status === 429 && !out.headers.has("retry-after")) out.headers.set("retry-after", String(Math.ceil((HOUR_MS - (Date.now() % HOUR_MS)) / 1000)));
    // A browser program may read the header, on a 429 or a 503, only when it is exposed.
    if (out.headers.has("retry-after")) out.headers.set("access-control-expose-headers", "Retry-After");
    return out;
  },

  /**
   * Every 15 minutes: the bands document from the quarter's capture rows (src/bands-now.ts); then,
   * once it is stored, the newcomers' provisional figures (src/provisional.ts), which read the
   * capture again, so that nothing of theirs can stop or delay bands/now.
   */
  // Awaited, not handed to waitUntil, so a failed run is an exception in the cron's outcomes.
  // The quarter after 00:00Z also writes the report cards' withheld list, before the daily run.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const at = controller.scheduledTime, capture = env.BRIDGE.getByName("feed");
    // Its own trigger, 7 minutes after each quarter: the DXCC entity figures (src/dxcc-next.ts), alone.
    // Its trees are imported here only, never at load: every isolate loads this module. They are
    // a Text module (wrangler.jsonc's rules), so not script source in every isolate: the import
    // gives the file's text, parsed for this run only.
    if (controller.cron === DXCC_CRON) {
      const { default: text } = (await import("./dxcc-model.json")) as unknown as { default: string };
      const model = JSON.parse(text) as DxModel;
      return void (await refreshDxcc(at, { bucket: env.ARCHIVE, capture, model, reduced: () => unpacked<DxModel>(import("./dxcc-reduced-model.json.gz")) }));
    }
    // Once an hour, alone too: the earlier hours those figures read and the bucket lacks.
    if (controller.cron === REBUILD_CRON) return void (await rebuildDxcc(at, { bucket: env.ARCHIVE, capture }));
    // Once a day, alone: the fingerprint of the forecasts kept as issued (src/issued.ts).
    if (controller.cron === DAILY_CRON) return void (await fingerprintIssued(at, env.ARCHIVE));
    // For the website's front page, alone: NOAA's space weather each time, and the last seven days at
    // minute 25, when the full hour's window has been stored again with its late rows. Side by side:
    // neither waits for the other or stops it, and the failure of either fails the run.
    if (controller.cron === FRONT_CRON) {
      const done = await Promise.allSettled([
        refreshSpace(at, { bucket: env.ARCHIVE, fetch }),
        new Date(at).getUTCMinutes() === 25 && refreshDays(at, { bucket: env.ARCHIVE }),
      ]);
      done.forEach((r, i) => {
        if (r.status === "rejected") console.error(`front page: ${i ? "refreshDays" : "refreshSpace"} failed:`, r.reason instanceof Error ? r.reason.message : String(r.reason));
      });
      const failed = done.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
    const first = await Promise.allSettled([
      refreshBands(at, { bucket: env.ARCHIVE, capture, model: bandsModel as Model, reduced: () => unpacked<Model>(import("./bands-reduced-model.json.gz")) }),
      at % 86_400_000 < 15 * 60_000 && env.OUTCOMES.getByName("log").writeCardsWithheld(at),
    ]);
    const provisional = await runProvisional(env.CARDS, capture, at).then(
      () => null,
      (e: unknown) => ({ reason: e }),
    );
    // Last, and never throwing, so that a slow or failing GitHub costs nothing above (src/jobs.ts).
    await startJobs(at, env.GITHUB_DISPATCH);
    const failed = first.find((r) => r.status === "rejected") ?? provisional;
    if (failed) throw failed.reason;
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
    if (url.pathname.startsWith("/v0/")) return v0(request, env, url);
    // One bridge, one connection: always the same object.
    const bridge = env.BRIDGE.getByName("feed");
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/status") {
      const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 24, 1), 192);
      return Response.json({ ...(await bridge.status(hours)), attribution: ATTRIBUTION });
    }

    // Everything below returns spots. Whether spots from the feed may be served openly is
    // a question for PSKReporter's maintainers first, so these need the token.
    if (url.pathname === "/heard" || url.pathname.startsWith("/capture")) {
      if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
    }
    if (url.pathname === "/heard") {
      const call = url.searchParams.get("call");
      if (!call) return new Response("call is required", { status: 400 });
      const minutes = Math.min(Math.max(Number(url.searchParams.get("minutes")) || 25, 1), 25);
      return Response.json(await bridge.heard(call, minutes, url.searchParams.get("band") ?? undefined));
    }
    // The owner's second copy of the decode files and the kept forecasts (src/copy.ts).
    if (url.pathname === "/capture/objects" || url.pathname === "/capture/object") return copyRoute(request, env, url);
    if (url.pathname === "/capture") {
      const after = Number(url.searchParams.get("after")) || 0;
      return Response.json(await bridge.captureList(after, 1000));
    }
    const one = url.pathname.match(/^\/capture\/(\d+)$/);
    if (one) {
      const data = await bridge.captureGet(Number(one[1]));
      if (!data) return new Response("Not found", { status: 404 });
      return new Response(data, { headers: { "content-type": "application/gzip" } });
    }
    return new Response("Not found", { status: 404 });
}

/** What clients send in and ask for. Of it the bridge is given only what a score request or GET /v0/dxcc/heard needs. */
async function v0(request: Request, env: Env, url: URL): Promise<Response> {
  if (["/v0/removal", "/v0/removals", "/v0/removals/live", "/v0/removals/suffixed", "/v0/export", "/v0/export/decodes", "/v0/export/history", "/v0/export/outcomes", "/v0/export/scores", "/v0/export/past-calls"].includes(url.pathname)) return removal(request, env, url);
  if (url.pathname === "/v0/past-calls") return pastCalls(request, env);
  if (url.pathname === "/v0/counts") return counts(request, env);
  if (url.pathname === "/v0/versions" || url.pathname.startsWith("/v0/versions/")) return versions(request, env, url);
  if (url.pathname === "/v0/bands/now") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    return bandsNow(url, { bucket: env.ARCHIVE, cache: caches.default, now: Date.now() });
  }
  if (url.pathname === "/v0/dxcc/next") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    return dxccNext(url, { bucket: env.ARCHIVE, cache: caches.default, now: Date.now() });
  }
  const front = FRONT[url.pathname];
  if (front) {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    return front(url, { bucket: env.ARCHIVE, cache: caches.default, now: Date.now() });
  }
  // How long ago each entity was last heard in a field: from the bridge's memory (src/dxcc-heard.ts).
  if (url.pathname === "/v0/dxcc/heard") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    return dxccHeard(url, { bridge: env.BRIDGE.getByName("feed"), cache: caches.default, now: Date.now() });
  }
  // Who may hear a square, by field: areas and counts only (src/reach.ts).
  if (url.pathname === "/v0/reach") return reachRoute(request, { bucket: env.ARCHIVE, cache: caches.default, now: Date.now(), models: reachTrees, reduced: reachReducedTrees });
  // The station report card: read from the daily run's shards (src/cards.ts).
  // The cards' own bucket (osn-cards), apart from the capture.
  if (isCardPath(url.pathname)) return cardRoute(request, url, { bucket: env.CARDS, cache: caches.default, now: Date.now(), rbnCheck: env.RBN_CHECK });
  // What receivers decoded: its own object, behind its own switch (src/heard-object.ts).
  if (url.pathname === "/v0/heard") return heardRoute(request, env);
  if (url.pathname === "/v0/heard/history") return heardHistoryRoute(request, env);
  // The owner's private count of decode records (decision 203): the token only, no CORS.
  if (url.pathname === "/v0/heard/counts") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
    return heardCountsRoute(env);
  }
  // The owner's watch on the 10 GB per-object limit: each SQLite-backed object's size on disk and
  // rows per table (src/storage-size.ts). The feed bridge's size is on /status.
  if (url.pathname === "/v0/storage") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
    const [outcomes, heard] = await Promise.all([env.OUTCOMES.getByName("log").storage(), heardStorageOf(env)]);
    return Response.json({ outcomes, ...heard });
  }
  const posts = ["/v0/outcome", "/v0/station", "/v0/score", "/v0/check"];
  const gets = ["/v0/outcomes", "/v0/stations", "/v0/scores", "/v0/programs", "/v0/stats", "/v0/fingerprints"];
  const method = posts.includes(url.pathname) ? "POST" : gets.includes(url.pathname) ? "GET" : null;
  if (!method) return new Response("Not found", { status: 404 });
  if (request.method !== method) return new Response("Method not allowed", { status: 405, headers: { allow: method } });
  // One object holds everything sent in.
  const outcomes = env.OUTCOMES.getByName("log");

  // Totals by program only: open to all.
  if (url.pathname === "/v0/programs") return Response.json(await outcomes.programs(), { headers: { "cache-control": "public, max-age=300" } });
  if (url.pathname === "/v0/stats") return stats(env, url);
  // Decision 118: the hourly hash chain, hashes only, for the public repository's copy.
  if (url.pathname === "/v0/fingerprints") {
    return Response.json(await outcomes.fingerprints(url.searchParams.get("after")), { headers: { "cache-control": "public, max-age=300" } });
  }
  if (method === "GET") {
    // What was sent in is read back only by the owner, for the Gate 0 analysis.
    if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
    if (url.pathname === "/v0/stations") return Response.json(await outcomes.listStations());
    const after = Number(url.searchParams.get("after")) || 0;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 1000, 1), 5000);
    if (url.pathname === "/v0/scores") return Response.json(await outcomes.listScores(after, limit));
    return Response.json(await outcomes.listOutcomes(after, limit));
  }

  // Counted by the program that says it sent the request (decision 94: none is special).
  const userAgent = request.headers.get("user-agent");
  const kind = url.pathname.slice("/v0/".length) as "outcome" | "station" | "score" | "check";
  const body = await readCapped(request, MAX_BODY_BYTES);
  // Refused before it is read: no work for the object, and nothing counted.
  if (body.error) return refuse(body.error);
  // The address is never stored: only the day's marker of it, to count requests for the hour.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (kind === "outcome" || kind === "check") {
    const records = typeof body.json === "object" && body.json !== null ? (body.json as { records?: unknown }).records : undefined;
    // A check runs the same checks and limits and stores nothing.
    const { error, accepted, refused } = await (kind === "check" ? outcomes.checkOutcomes(records, ip, userAgent) : outcomes.addOutcomes(records, ip, userAgent));
    return Response.json(error ? { accepted, refused, why: error.why } : { accepted, refused }, {
      status: error?.status ?? 200, headers: error?.retryAfter === undefined ? undefined : { "retry-after": String(error.retryAfter) },
    });
  }
  if (kind === "station") {
    const { error } = await outcomes.setStation(body.json, ip, userAgent);
    return error ? refuse(error) : new Response(null, { status: 204 });
  }
  // Checked and counted against the hour's limit first, so a refused request never
  // reaches the bridge. The bridge holds the recent reports and says how likely each
  // station is to hear the operator; if it cannot answer, the reply carries no scores.
  // The failure is logged (its message only, nothing from the request) so it shows in
  // Workers Logs.
  // Timed for Workers Logs (src/timing.ts): each call's trip here, each object's part there,
  // joined by the id.
  const id = timingId();
  const admitAt = Date.now();
  const admitted = await outcomes.admitScore(body.json, ip, userAgent, { id, sentAt: admitAt });
  const admitMs = Date.now() - admitAt;
  if (!admitted.request) return refuse(admitted.error!);
  // The bridge is given what it needs and no more: never the operator's dB (decision 117).
  // The version admitted scores the whole request, its curves included (decision 118).
  const { request: asked, version, curves, needsInputs } = admitted;
  const { call, grid, band, mode, targets } = asked;
  const timing = { id, sentAt: Date.now() };
  let ok = true;
  const bridge = env.BRIDGE.getByName("feed");
  const hears = bridge.hearsYou({ call, grid, band, mode, targets, ...(curves && { curves }), timing }).catch((e: unknown) => {
    ok = false;
    console.error("score: hearsYou failed:", e instanceof Error ? e.message : String(e));
    return [];
  });
  // Score version 1's inputs: for the kept copy (decision 154), and for p itself under a version
  // with a form (decision 153), which gives no p without them. Waited for at most INPUTS_WAIT_MS
  // past hearsYou's answer; a late answer is not kept, and the copy says "failed".
  const inputs = asked.keep || needsInputs ? Promise.resolve().then(() => bridge.windowInputs({ call, band, mode, targets })).catch((e: unknown) => {
    console.error("score: windowInputs failed:", e instanceof Error ? e.message : String(e));
    return undefined;
  }) : undefined;
  const estimates = await hears;
  const totalMs = Date.now() - timing.sentAt;
  const spots = inputs && (await within(inputs, INPUTS_WAIT_MS));
  const inputsMs = Date.now() - timing.sentAt - totalMs;
  const answerAt = Date.now();
  const reply = await outcomes.answerScore(asked, estimates, version, { id, sentAt: answerAt }, spots);
  // totalMs is the bridge's trip alone, as before; inputsMs what was waited past it for the inputs;
  // admitMs and answerMs are the Outcomes object's.
  console.log(timingRecord({ msg: "hearsYou-timing", side: "worker", id, ask: asked }, { totalMs, ok, inputsMs, admitMs, answerMs: Date.now() - answerAt }));
  return Response.json(reply);
}

/**
 * The owner's score versions (decision 118, with the owner's answers of 2026-12-07):
 * nothing about them is public yet. GET /v0/versions lists them; POST /v0/versions
 * announces one; POST /v0/versions/withdraw withdraws one before its read; POST
 * /v0/versions/read gives the owner a version's read, once 118's conditions hold. Its reply
 * holds `owner_only` (the blind salts, decision 120) and is never published as it is: only
 * what `tools/verify-read.mjs --publish` writes from it is.
 */
async function versions(request: Request, env: Env, url: URL): Promise<Response> {
  const routes: Record<string, string[]> = { "/v0/versions": ["GET", "POST"], "/v0/versions/withdraw": ["POST"], "/v0/versions/read": ["POST"] };
  const methods = routes[url.pathname];
  if (!methods) return new Response("Not found", { status: 404 });
  if (!methods.includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { allow: methods.join(", ") } });
  if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
  const outcomes = env.OUTCOMES.getByName("log");
  if (request.method === "GET") return Response.json(await outcomes.listVersions());
  const body = await readCapped(request, MAX_BODY_BYTES);
  if (body.error) return refuse(body.error);
  const version = typeof body.json === "object" && body.json !== null ? (body.json as { version?: unknown }).version : undefined;
  const got =
    url.pathname === "/v0/versions" ? await outcomes.announce(body.json)
    : url.pathname === "/v0/versions/withdraw" ? await outcomes.withdraw(version)
    : await outcomes.readVersion(version);
  if (got.error) return Response.json({ why: got.error.why }, { status: got.error.status });
  return Response.json(got.value, { status: url.pathname === "/v0/versions" ? 201 : 200 });
}

/**
 * The owner's removal tools (decision 75). Any plausible request naming a callsign is
 * enough, so what a request sets aside can be brought back until it is deleted.
 */
async function removal(request: Request, env: Env, url: URL): Promise<Response> {
  const methods = url.pathname === "/v0/removal" ? ["POST", "DELETE"] : ["GET"];
  if (!methods.includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { allow: methods.join(", ") } });
  if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
  const outcomes = env.OUTCOMES.getByName("log");
  if (url.pathname === "/v0/removals") return Response.json(await outcomes.listSetAside());
  // How far the live part of removals has got (decision 215): files still to strip, by callsign.
  if (url.pathname === "/v0/removals/live") return Response.json(await liveStatusOf(env));
  // How many rows are still held under a callsign with a prefix or suffix (legal audit P2-4.1).
  if (url.pathname === "/v0/removals/suffixed") return Response.json(await outcomes.suffixedCounts());
  if (url.pathname === "/v0/export/history") return historyPart(env, url);

  let given: unknown = url.searchParams.get("call");
  if (url.pathname === "/v0/removal") {
    const body = await readCapped(request, MAX_BODY_BYTES);
    if (body.error) return refuse(body.error);
    given = typeof body.json === "object" && body.json !== null ? (body.json as { call?: unknown }).call : undefined;
  }
  // Stored callsigns are in capitals, as the intake requires.
  const call = typeof given === "string" ? given.trim().toUpperCase() : "";
  if (!isCall(call)) return refuse({ status: 400, why: "call: must be a callsign, at most 11 characters" });
  if (url.pathname === "/v0/export") {
    // The contact records and score copies as counts, with the request that gives them in pages.
    const copy = await outcomes.exportCall(call);
    const read = (what: string) => `/v0/export/${what}?call=${encodeURIComponent(call)}`;
    const paged = { outcomes: { rows: copy.outcomes, read: read("outcomes") }, scores: { rows: copy.scores, read: read("scores") } };
    return Response.json({ ...copy, ...paged, pastCalls: await pastCallsOf(env, call), ...(await decodesOf(env, call)) });
  }
  if (url.pathname === "/v0/export/decodes") return decodesPage(env, url, call);
  if (["/v0/export/outcomes", "/v0/export/scores", "/v0/export/past-calls"].includes(url.pathname)) return rowsPage(env, url, call);
  const set = request.method === "POST";
  const done = await (set ? outcomes.setAside(call) : outcomes.undoSetAside(call));
  // An undo refused for the moment changes nothing, here or below.
  if ("error" in done) return Response.json({ why: done.error.why }, { status: done.error.status });
  await outcomes.writeCardsWithheld(Date.now());
  // Then the callsign's decode history (src/heard-history.ts) and the transmission parts in its
  // live decode records (decision 215), neither of which ever fails the removal.
  return Response.json({ ...done, history: await setHistoryAsideOf(env, call, set), live: await setLiveAsideOf(env, call, set) });
}

/** GET /v0/export/decodes, the owner's only: a page of the callsign's live decode records, as stored. */
async function decodesPage(env: Env, url: URL, call: string): Promise<Response> {
  const after = url.searchParams.get("after") ?? "0";
  if (!/^[0-9]{1,15}$/.test(after)) return refuse({ status: 400, why: "after: the number the page before gave in next" });
  return new Response(await decodesPageOf(env, call, Number(after)), { headers: { "content-type": "application/json" } });
}

/**
 * GET /v0/export/outcomes, /scores and /past-calls, the owner's only: a page of the callsign's
 * contact records, score copies or past calls, each as the one-reply copy gave it, never parsed
 * again here; `next` is the request for the next page, or null after the last.
 */
async function rowsPage(env: Env, url: URL, call: string): Promise<Response> {
  const after = url.searchParams.get("after") ?? "0";
  if (!/^[0-9]{1,15}$/.test(after)) return refuse({ status: 400, why: "after: the number the page before gave in next" });
  const kind = url.pathname.slice("/v0/export/".length) as "outcomes" | "scores" | "past-calls";
  const page = kind === "past-calls" ? await pastCallsPageOf(env, call, Number(after)) : await env.OUTCOMES.getByName("log").exportRows(kind, call, Number(after));
  const next = page.after === null ? null : `${url.pathname}?call=${encodeURIComponent(call)}&after=${page.after}`;
  const key = kind === "past-calls" ? "pastCalls" : kind;
  return new Response(`{"${key}":[${page.texts.join(",")}],"next":${JSON.stringify(next)}}`, { headers: { "content-type": "application/json" } });
}

/** GET /v0/export/history?key=, the owner's only: one history part held and not set aside, as stored (gzipped JSON lines), streamed. */
async function historyPart(env: Env, url: URL): Promise<Response> {
  const key = url.searchParams.get("key") ?? "";
  if (!key.startsWith("heard/v1/history/")) return refuse({ status: 400, why: "key: a history part's key, as the copy lists it" });
  const body = await historyPartOf(env, key);
  if (!body) return Response.json({ why: "key: no such history part is held" }, { status: 404 });
  return new Response(body, { headers: { "content-type": "application/gzip" } });
}

/** GET /v0/past-calls, the owner's only: how many past calls are worked out, and how many days wait. */
async function pastCalls(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
  return Response.json(await pastCallsCount(env));
}

/**
 * GET /v0/counts, the owner's only, by UTC day: `live`, decode batches taken by POST /v0/heard
 * and the files and bytes (gzipped) written for them; `history`, the parts and bytes stored by
 * POST /v0/heard/history; `scores`, score requests by program and version, accepted and
 * refused, Q0TEST's apart (`test`), for the last 31 days; `outcomes`, contact outcome records
 * the same way, with repeats apart. Counted when they happen, so the uploads start on the day
 * this was deployed.
 */
async function counts(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (!(await authorised(request, env))) return new Response("Unauthorized", { status: 401 });
  const log = env.OUTCOMES.getByName("log");
  const [uploads, scores, outcomes] = await Promise.all([uploadCountsOf(env), log.scoreCounts(), log.outcomeCounts()]);
  return Response.json({ ...uploads, scores, outcomes });
}

/**
 * Network-wide figures for the public progress page: counts and shares only (decisions 9
 * and 69). Each object builds its section at most once in five minutes. A section whose
 * object fails is null; the rest is still given.
 */
async function stats(env: Env, url: URL): Promise<Response> {
  // The whole reply is kept at the edge for five minutes, under one key whatever the query,
  // so repeated requests reach neither object.
  const key = new Request(new URL("/v0/stats", url.origin));
  const kept = await caches.default.match(key);
  if (kept) return kept;
  const section = <T>(get: () => T | Promise<T>) => Promise.resolve().then(get).catch(() => null);
  const [feed, held] = await Promise.all([
    section(() => env.BRIDGE.getByName("feed").stats()),
    section(() => env.OUTCOMES.getByName("log").stats()),
  ]);
  // The version in force decides (decision 118); without the object, the setting does.
  const phase = held?.phase ?? (parseContact(env.CONTACT_CURVE) ? "testing" : "learning");
  const { asOf: feedAsOf, ...feedFigures } = feed ?? { asOf: undefined };
  const built = [feedAsOf, held?.asOf].filter((t) => t !== undefined);
  const reply = Response.json(
    {
      asOf: built.length ? Math.min(...built) : Math.floor(Date.now() / 1000),
      floor: FLOOR,
      feed: feed ? feedFigures : null,
      records: held?.records ?? null,
      gate: held?.gate ? { ...held.gate, phase } : null,
      score: { state: phase, bandsScored: [...SCORED_BANDS], modesScored: [...SCORED_MODES] },
      attribution: ATTRIBUTION,
    },
    { headers: { "cache-control": "public, max-age=300" } },
  );
  // A reply missing a section is not kept, so the next request tries again.
  if (feed && held?.records) await caches.default.put(key, reply.clone());
  return reply;
}

/** What `p` gives, or undefined once `ms` have passed. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const refuse = (r: Refusal) => Response.json({ why: r.why }, { status: r.status });

async function authorised(request: Request, env: Env): Promise<boolean> {
  if (!env.QUERY_TOKEN) return false;
  const utf8 = new TextEncoder();
  // Hashing first gives two values of equal length to compare in constant time.
  const [given, wanted] = await Promise.all([
    crypto.subtle.digest("SHA-256", utf8.encode(request.headers.get("authorization") ?? "")),
    crypto.subtle.digest("SHA-256", utf8.encode(`Bearer ${env.QUERY_TOKEN}`)),
  ]);
  return crypto.subtle.timingSafeEqual(given, wanted);
}

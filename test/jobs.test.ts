// The server starts the repository's scheduled jobs on time (src/jobs.ts), since GitHub's own
// schedules run late or not at all: at the right ticks, through GitHub's documented call, after
// the rest of the cron's work, and never at its cost. No test reaches GitHub.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
/** What the cron did, in order. */
let order: string[], bandsFail: boolean;
vi.mock("../src/bands-now", () => ({
  bandsNow: async () => new Response(null, { status: 404 }),
  refreshBands: async () => {
    order.push("bands");
    if (bandsFail) throw new Error("bands down");
  },
}));
vi.mock("../src/provisional", () => ({
  runProvisional: async () => {
    await new Promise((r) => setTimeout(r, 5));
    order.push("provisional");
  },
}));
vi.mock("../src/dxcc-next", () => ({ DXCC_CRON: "7,22,37,52 * * * *", REBUILD_CRON: "12 * * * *", rebuildDxcc: async () => void order.push("rebuild"), dxccNext: async () => new Response(null), refreshDxcc: async () => void order.push("dxcc") }));

const { default: worker } = await import("../src/index");

const TOKEN = "made-up-token";
const DAY = Date.parse("2027-01-15T00:00:00Z"), Q = 15 * 60_000;
const API = "https://api.github.com/repos/kd9taw/open-spotting-network/actions/workflows/";
const at = (time: string) => Date.parse(`2027-01-15T${time}:00Z`);

let calls: { url: string; init: RequestInit }[], answer: (init: RequestInit) => Promise<Response>, logged: string[];
beforeEach(() => {
  order = [];
  bandsFail = false;
  calls = [];
  logged = [];
  answer = async () => Response.json({ workflow_run_id: 1 });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    order.push("github");
    calls.push({ url, init });
    return answer(init);
  });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(`${level}: ${a.map(String).join(" ")}`));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const env = (token?: string) =>
  ({ BRIDGE: { getByName: () => ({}) }, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) }, ...(token && { GITHUB_DISPATCH: token }) }) as unknown as Env;
const tick = (time: number, token: string | undefined = TOKEN, cron = "*/15 * * * *") => worker.scheduled({ scheduledTime: time, cron, noRetry() {} } as ScheduledController, env(token));

describe("which job starts when", () => {
  it("starts each job at its ticks over a whole day, and nothing at the others", async () => {
    const seen: Record<string, string[]> = {};
    for (let t = DAY; t < DAY + 96 * Q; t += Q) {
      calls = [];
      await tick(t);
      for (const c of calls) (seen[c.url.slice(API.length).split("/")[0]!] ??= []).push(new Date(t).toISOString().slice(11, 16));
    }
    expect(seen).toEqual({
      "cards.yml": ["00:30", "01:15"],
      "summaries.yml": ["01:45", "02:30"],
      "fingerprints.yml": Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:45`),
    });
  });

  it("names workflows that exist, can be started by hand and never overlap themselves", () => {
    for (const name of ["cards", "summaries", "fingerprints"]) {
      const text = readFileSync(`.github/workflows/${name}.yml`, "utf8");
      expect(text).toMatch(/^ {2}workflow_dispatch:/m);
      expect(text).toContain(`concurrency:\n  group: ${name}\n  cancel-in-progress: false`);
      // GitHub's own schedule stays as the backup.
      expect(text).toMatch(/^ {2}schedule:/m);
    }
  });

  it("starts nothing from the DXCC trigger", async () => {
    await tick(at("00:30"), TOKEN, "7,22,37,52 * * * *");
    expect(order).toEqual(["dxcc"]);
  });
});

describe("the call", () => {
  it("is GitHub's documented one, on main, with a generic name and no redirect followed", async () => {
    await tick(at("00:30"));
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(`${API}cards.yml/dispatches`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ ref: "main" });
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      "user-agent": "osn-jobs/1",
      "x-github-api-version": "2026-03-10",
    });
    // "error" would throw in the Worker at its compatibility date.
    expect(init.redirect).toBe("manual");
  });

  it("goes to no other address when GitHub answers with a redirect, and says so", async () => {
    answer = async () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } });
    await tick(at("00:30"));
    expect(calls.map((c) => c.url)).toEqual([`${API}cards.yml/dispatches`]);
    expect(logged).toEqual(["error: jobs: cards.yml not started: 307"]);
  });
});

describe("the rest of the cron is never put at risk", () => {
  it("starts the jobs after everything else, and also when the bands run failed", async () => {
    await tick(at("00:30"));
    expect(order).toEqual(["bands", "provisional", "github"]);
    order = [];
    bandsFail = true;
    await expect(tick(at("00:30"))).rejects.toThrow("bands down");
    expect(order).toEqual(["bands", "provisional", "github"]);
  });

  it("gives up on a GitHub that never answers, and the run still succeeds", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException("late", "TimeoutError")), 5);
      return c.signal;
    });
    answer = (init) => new Promise((_, no) => init.signal?.addEventListener("abort", () => no(init.signal!.reason)));
    await tick(at("01:45"));
    expect(limit.mock.calls.every(([ms]) => ms <= 10_000)).toBe(true);
    expect(logged.sort()).toEqual(["error: jobs: fingerprints.yml not started: TimeoutError", "error: jobs: summaries.yml not started: TimeoutError"]);
  });

  it("one job's failure does not stop the other's start", async () => {
    let n = 0;
    answer = async () => {
      if (n++ === 0) throw new TypeError("network");
      return Response.json({});
    };
    await tick(at("01:45"));
    expect(calls).toHaveLength(2);
    expect(logged.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(logged.filter((l) => l.startsWith("log"))).toHaveLength(1);
  });
});

describe("the token", () => {
  it("not set: no call, one quiet line when a job is due, none otherwise", async () => {
    await worker.scheduled({ scheduledTime: at("01:45"), cron: "*/15 * * * *", noRetry() {} } as ScheduledController, env());
    expect(calls).toEqual([]);
    expect(logged).toEqual(["log: jobs: no GITHUB_DISPATCH, nothing started"]);
    logged = [];
    await worker.scheduled({ scheduledTime: at("12:00"), cron: "*/15 * * * *", noRetry() {} } as ScheduledController, env());
    expect(logged).toEqual([]);
  });

  it("refused: logs the workflow and the status, never the token or what GitHub said", async () => {
    answer = async () => new Response(`bad credentials: ${TOKEN}`, { status: 401, statusText: TOKEN });
    await tick(at("00:30"));
    expect(logged).toEqual(["error: jobs: cards.yml not started: 401"]);
  });

  it("an error that quotes the token is logged by its name alone", async () => {
    answer = async () => { throw new TypeError(`invalid header value: Bearer ${TOKEN}`); };
    await tick(at("00:30"));
    expect(logged).toEqual(["error: jobs: cards.yml not started: TypeError"]);
  });

  it("started: says so without the token", async () => {
    await tick(at("00:30"));
    expect(logged).toEqual(["log: jobs: cards.yml started"]);
  });
});

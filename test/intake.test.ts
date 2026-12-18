import { beforeEach, describe, expect, it } from "vitest";
import {
  Intake, MAX_BODY_BYTES, checkOutcome, checkScore, checkStation, readCapped, scoreReply, shows, markerFor, parseContact,
  canonical, type IntakeRows, type Outcome, type ScoreNote, type Station,
} from "../src/intake";

class FakeRows implements IntakeRows {
  held: { id: number; at: number; from: string; record: Outcome }[] = [];
  declared: { at: number; record: Station }[] = [];
  counts = new Map<string, number>();
  notes: { id: number; at: number; note: ScoreNote }[] = [];
  insertScore(at: number, note: ScoreNote) {
    this.notes.push({ id: this.notes.length + 1, at, note });
  }
  scoresAfter(id: number, limit: number) {
    return this.notes.filter((n) => n.id > id).slice(0, limit);
  }
  dropScoresBefore(before: number, windowMs: number) {
    const used = (n: { at: number; note: ScoreNote }) =>
      this.held.some(({ record: r }) =>
        r.kind === "call" && r.call === n.note.call && r.band === n.note.band && r.mode === n.note.mode && r.t * 1000 >= n.at && r.t * 1000 <= n.at + windowMs);
    this.notes = this.notes.filter((n) => n.at >= before || used(n));
  }
  insertOutcome(at: number, r: Outcome, from: string) {
    if (this.held.some(({ record: h }) => canonical(h) === canonical(r))) return false;
    this.held.push({ id: this.held.length + 1, at, from, record: r });
    return true;
  }
  putStation(at: number, record: Station) {
    if (!this.declared.some((d) => canonical(d.record) === canonical(record))) this.declared.push({ at, record });
  }
  count(key: string, hour: number) {
    return this.counts.get(`${hour} ${key}`) ?? 0;
  }
  bump(key: string, hour: number) {
    this.counts.set(`${hour} ${key}`, this.count(key, hour) + 1);
  }
  dropCountsBefore(hour: number) {
    for (const k of [...this.counts.keys()]) if (Number(k.split(" ")[0]) < hour) this.counts.delete(k);
  }
  salts = new Map<number, string>();
  dropSaltsBefore(day: number) {
    for (const d of [...this.salts.keys()]) if (d < day) this.salts.delete(d);
  }
  outcomesAfter(id: number, limit: number) {
    return this.held.filter((r) => r.id > id).slice(0, limit);
  }
  stations() {
    return this.declared;
  }
}

const HOUR = 3600_000;
let now: number;
let rows: FakeRows;
let intake: Intake;
const nowS = () => Math.floor(now / 1000);

const call = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call: "W9XYZ", app: "nexus/1.2.3", t: nowS() - 700, band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: 0.31, shown: false, ok: true, logged: true, ...extra,
});
const qsy = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "qsy", call: "W9XYZ", app: "nexus/1.2.3", t: nowS() - 900, band: "17m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", surface: "needed", rule: "nearRx", p: 0.4, shown: true, decoded: true, ok: false, logged: false, ...extra,
});
const station = (extra: Record<string, unknown> = {}) => ({
  v: 1, call: "KD9TAW", powerW: 100, antenna: { kind: "dipole", note: "inverted V", heightM: 12, direction: "fixed", gainDbi: 2.1 }, grid: "EN52", ...extra,
});
const without = (o: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
const why = (r: { ok: boolean; why?: string }) => (r.ok ? "accepted" : r.why);

beforeEach(() => {
  now = 1_800_000_000_000;
  rows = new FakeRows();
  intake = new Intake({ now: () => now, rows });
});

describe("one outcome record", () => {
  it("accepts a call record and a band-change record as the clients send them", () => {
    expect(checkOutcome(call(), nowS())).toEqual({ ok: true, record: call() });
    expect(checkOutcome(qsy(), nowS())).toEqual({ ok: true, record: qsy() });
  });

  it("accepts the values a client sends when it has no decode and no score", () => {
    const r = checkOutcome(call({ snr: null, snrAge: null, p: null, shown: null }), nowS());
    expect(r).toMatchObject({ ok: true, record: { snr: null, snrAge: null, p: null, shown: null } });
  });

  it("refuses anything that is not an object", () => {
    for (const bad of [null, 7, "x", [call()]]) expect(checkOutcome(bad, nowS()).ok).toBe(false);
  });

  const bad: [string, Record<string, unknown>][] = [
    ["v", { v: 2 }],
    ["kind", { kind: "spot" }],
    ["call", { call: "w9xyz" }],
    ["call", { call: "NOTACALL" }],
    ["uid", { uid: "0123456789abcdef" }],
    ["app", { app: "" }],
    ["app", { app: "x".repeat(41) }],
    ["app", { app: 3 }],
    ["t", { t: 1_800_000_000.5 }],
    ["t", { t: 1_800_000_000 - 7 * 86400 - 1 }],
    ["t", { t: 1_800_000_000 + 601 }],
    ["band", { band: "" }],
    ["band", { band: "twenty metres" }],
    ["mode", { mode: "CW" }],
    ["me", { me: "EN52td" }],
    ["me", { me: "SS52" }],
    ["dx", { dx: "QA1XYZ/QRP/P" }],
    ["dx", { dx: "qa1xyz" }],
    ["dx", { dx: "HELLO" }],
    ["dx", { dx: "K1 ABC" }],
    ["snr", { snr: -41 }],
    ["snr", { snr: 61 }],
    ["snr", { snr: -3.5 }],
    ["snrAge", { snrAge: -1 }],
    ["snrAge", { snrAge: 601 }],
    ["ntx", { ntx: 1 }],
    ["ntx", { ntx: 501 }],
    ["ntx", { ntx: null }],
    ["init", { init: "them" }],
    ["p", { p: 1.01 }],
    ["p", { p: -0.1 }],
    ["p", { p: "0.5" }],
    ["shown", { shown: "yes" }],
    ["ok", { ok: null }],
    ["ok", { ok: 1 }],
    ["logged", { logged: null }],
    // Decision 40: a contact can count without a log entry, but a logged one is a contact.
    ["logged", { ok: false, logged: true }],
  ];
  it.each(bad)("refuses a call record with a bad %s (%j) and names the field", (field, extra) => {
    const r = checkOutcome(call(extra), nowS());
    expect(r.ok).toBe(false);
    expect(why(r)).toMatch(new RegExp(`^${field}: `));
  });

  it("accepts the edges of each range", () => {
    for (const extra of [
      { t: nowS() - 7 * 86400 }, { t: nowS() + 600 }, { snr: -40 }, { snr: 60 }, { snrAge: 0 }, { snrAge: 600 },
      { ntx: 2 }, { ntx: 500 }, { p: 0 }, { p: 1 }, { init: "cq" }, { init: "tail" }, { mode: "FT4" }, { dx: "VP8/Q4ABC/P" },
    ]) expect(why(checkOutcome(call(extra), nowS()))).toBe("accepted");
  });

  it.each([
    ["surface", { surface: "" }],
    ["surface", { surface: "x".repeat(25) }],
    ["rule", { rule: 5 }],
    ["decoded", { decoded: null }],
  ] as [string, Record<string, unknown>][])("refuses a band-change record with a bad %s (%j)", (field, extra) => {
    expect(why(checkOutcome(qsy(extra), nowS()))).toMatch(new RegExp(`^${field}: `));
  });

  it("refuses a record with a required field missing", () => {
    expect(why(checkOutcome(without(call(), "ntx"), nowS()))).toMatch(/^ntx: /);
    expect(why(checkOutcome(without(qsy(), "decoded"), nowS()))).toMatch(/^decoded: /);
  });

  it("refuses keys it does not know, so nothing unplanned is stored", () => {
    expect(why(checkOutcome(call({ callsign: "KD9TAW" }), nowS()))).toBe("callsign: not a known field");
    // A field of the other kind is unknown too.
    expect(why(checkOutcome(call({ surface: "needed" }), nowS()))).toBe("surface: not a known field");
    expect(why(checkOutcome(qsy({ ntx: 3 }), nowS()))).toBe("ntx: not a known field");
  });
});

describe("a station's own description", () => {
  // An antenna with only its kind given: every other detail is optional (decision 38).
  const bare = { kind: "other", note: "", heightM: null, direction: null, gainDbi: null, mount: null, radials: null };

  it("takes how a vertical is mounted and how many radials it has", () => {
    for (const mount of ["ground", "raised"]) expect(why(checkStation(station({ antenna: { ...bare, kind: "vertical", mount, radials: 16 } })))).toBe("accepted");
    expect(why(checkStation(station({ antenna: { ...bare, kind: "vertical", radials: 0 } })))).toBe("accepted");
  });

  it("takes antenna height, direction and gain, each optional", () => {
    expect(why(checkStation(station({ antenna: bare })))).toBe("accepted");
    expect(why(checkStation(station({ antenna: { kind: "yagi", note: "" } })))).toBe("accepted");
    for (const direction of ["omni", "fixed", "rotatable"]) expect(why(checkStation(station({ antenna: { ...bare, direction } })))).toBe("accepted");
    expect(why(checkStation(station({ antenna: { ...bare, heightM: 0, gainDbi: -30 } })))).toBe("accepted");
    expect(why(checkStation(station({ antenna: { ...bare, heightM: 300, gainDbi: 40 } })))).toBe("accepted");
  });

  it("accepts a full record, and one with everything optional left empty", () => {
    expect(checkStation(station())).toEqual({ ok: true, record: station() });
    const empty = station({ powerW: null, antenna: null, grid: null });
    expect(checkStation(empty)).toEqual({ ok: true, record: empty });
  });

  it("accepts a locator in capitals or lower case and stores it in the standard form", () => {
    for (const grid of ["en52", "En52", "eN52TD", "en52td", "EN52TD"]) {
      const got = checkStation(station({ grid }));
      expect(got.ok && got.record.grid).toBe(grid.length === 4 ? "EN52" : "EN52td");
    }
    const asked = checkScore({ v: 1, call: "KD9TAW", grid: "en52TD", band: "20m", mode: "FT8", targets: [], keep: false });
    expect(asked.ok && asked.request.grid).toBe("EN52td");
    const told = checkOutcome(call({ me: "en52" }), nowS());
    expect(told.ok && told.record.me).toBe("EN52");
    expect(why(checkStation(station({ grid: "sn52" })))).toMatch(/^grid: /);
  });

  it("accepts four and six character locators, and nothing finer", () => {
    for (const grid of ["EN52", "EN52td"]) expect(why(checkStation(station({ grid })))).toBe("accepted");
    // Eight characters is a few hundred metres: enough to point at a house.
    expect(why(checkStation(station({ grid: "EN52td37" })))).toMatch(/^grid: /);
  });

  it.each([
    ["v", { v: 2 }],
    ["uid", { uid: "0123456789abcdef" }],
    ["call", { call: "not a call" }],
    ["call", { call: null }],
    ["powerW", { powerW: 0 }],
    ["powerW", { powerW: 2001 }],
    ["powerW", { powerW: "100" }],
    ["antenna", { antenna: "dipole" }],
    ["antenna", { antenna: { ...bare, kind: "beam" } }],
    ["antenna", { antenna: { ...bare, kind: "yagi", note: "x".repeat(81) } }],
    ["antenna", { antenna: { ...bare, kind: "yagi", gain: 7 } }],
    ["antenna", { antenna: { ...bare, heightM: -1 } }],
    ["antenna", { antenna: { ...bare, heightM: 301 } }],
    ["antenna", { antenna: { ...bare, direction: "north" } }],
    ["antenna", { antenna: { ...bare, gainDbi: 41 } }],
    ["antenna", { antenna: { ...bare, gainDbi: "7" } }],
    ["antenna", { antenna: { ...bare, mount: "tower" } }],
    ["antenna", { antenna: { ...bare, radials: -1 } }],
    ["antenna", { antenna: { ...bare, radials: 2.5 } }],
    ["antenna", { antenna: { ...bare, radials: 501 } }],
    ["grid", { grid: "EN5" }],
    ["grid", { grid: "EN52t" }],
    ["grid", { grid: "EN52td3777" }],
  ] as [string, Record<string, unknown>][])("refuses a bad %s (%j)", (field, extra) => {
    expect(why(checkStation(station(extra)))).toMatch(new RegExp(`^${field}: `));
  });

  it("accepts the edges of the power range and every antenna kind", () => {
    for (const powerW of [0.01, 2000]) expect(why(checkStation(station({ powerW })))).toBe("accepted");
    for (const kind of ["dipole", "vertical", "yagi", "loop", "endfed", "magloop", "other"])
      expect(why(checkStation(station({ antenna: { ...bare, kind } })))).toBe("accepted");
  });

  it("takes an antenna note in any language, but no control characters", () => {
    expect(why(checkStation(station({ antenna: { ...bare, note: "Draht, 20 m über Grund" } })))).toBe("accepted");
    expect(why(checkStation(station({ antenna: { ...bare, note: "a\nb" } })))).toMatch(/^antenna: /);
    // Characters that change how text is drawn or split, without being seen.
    for (const hidden of ["\u202e", "\u200b", "\u2028", "\u0085", "\ud800", "\u2066"]) {
      expect(why(checkStation(station({ antenna: { ...bare, note: `a${hidden}b` } })))).toMatch(/^antenna: /);
    }
    expect(why(checkStation(station({ antenna: { ...bare, note: "アンテナ 20m ñ é̀" } })))).toBe("accepted");
  });

  it("refuses keys it does not know", () => {
    expect(why(checkStation(station({ name: "Pat" })))).toBe("name: not a known field");
  });
});

describe("taking outcome records in", () => {
  it("stores good records and says which were refused and why", () => {
    const got = intake.addOutcomes([call(), call({ dx: "K1ABC", ntx: 1 }), qsy()], "1.2.3.4");
    expect(got).toEqual({ accepted: 2, refused: [{ i: 1, why: expect.stringMatching(/^ntx: /) }] });
    expect(rows.held.map((r) => r.record.kind)).toEqual(["call"]); // a band change is accepted and not stored
    expect(rows.held[0]!.at).toBe(now);
  });

  it("refuses a body that is not a list, and one of more than 50 records, storing nothing", () => {
    expect(intake.addOutcomes({ not: "a list" }, "1.2.3.4").error).toMatchObject({ status: 400 });
    const many = Array.from({ length: 51 }, (_, i) => call({ t: nowS() - 1000 - i }));
    expect(intake.addOutcomes(many, "1.2.3.4")).toMatchObject({ accepted: 0, error: { status: 400, why: expect.stringContaining("50") } });
    expect(rows.held).toHaveLength(0);
    expect(intake.addOutcomes(many.slice(0, 50), "1.2.3.4")).toEqual({ accepted: 50, refused: [] });
  });

  it("takes a record sent twice as accepted but stores it once", () => {
    expect(intake.addOutcomes([call(), call()], "1.2.3.4")).toEqual({ accepted: 2, refused: [], repeats: [1] });
    expect(intake.addOutcomes([call()], "1.2.3.4")).toEqual({ accepted: 1, refused: [], repeats: [0] });
    expect(rows.held).toHaveLength(1);
    // A difference in any field makes a different record.
    intake.addOutcomes([call({ ntx: 9 }), call({ band: "40m" }), call({ call: "Q9ZZZ" })], "1.2.3.4");
    expect(rows.held).toHaveLength(4);
  });

  // Nothing proves a callsign, so anyone can send under anyone's. These three keep a
  // false sender from erasing, blocking or silencing what the real operator sends.
  it("keeps a record that differs from one already held for the same call, time and station", () => {
    intake.addOutcomes([call({ ok: false, logged: false })], "6.6.6.6");
    expect(intake.addOutcomes([call({ ok: true })], "1.2.3.4").accepted).toBe(1);
    expect(rows.held.map((h) => h.record.ok)).toEqual([false, true]);
  });

  it("still ignores a record that is the same in every field, whatever order its fields come in", () => {
    const one = call();
    const reordered = Object.fromEntries(Object.entries(one).reverse());
    intake.addOutcomes([one], "1.2.3.4");
    expect(intake.addOutcomes([reordered], "1.2.3.4").accepted).toBe(1);
    expect(rows.held).toHaveLength(1);
  });

  it("does not let a flood under a callsign from one address stop that callsign elsewhere", () => {
    for (let i = 0; i < 4; i++) intake.addOutcomes(Array.from({ length: 50 }, (_, j) => call({ t: nowS() - 2000 - i * 50 - j })), "6.6.6.6");
    expect(intake.addOutcomes([call({ t: nowS() - 3000 })], "6.6.6.6").accepted).toBe(0);
    expect(intake.addOutcomes([call()], "1.2.3.4").accepted).toBe(1);
  });

  it("keeps every different station declaration for a callsign, so one cannot erase another", () => {
    intake.setStation(station({ powerW: 100 }), "1.2.3.4");
    intake.setStation(station({ powerW: 1500 }), "6.6.6.6");
    intake.setStation(station({ powerW: 100 }), "1.2.3.4");
    expect(intake.listStations().map((d) => d.record.powerW)).toEqual([100, 1500]);
  });

  // Decision 34: enough to see that a callsign's records came from many places, and no more.
  it("stores each record with the marker it was given, and never the address", () => {
    intake.addOutcomes([call()], "aaaa");
    intake.addOutcomes([call({ ntx: 5 })], "bbbb");
    expect(rows.held.map((h) => h.from)).toEqual(["aaaa", "bbbb"]);
    expect(JSON.stringify(rows.held)).not.toMatch(/1\.2\.3\.4|5\.6\.7\.8/);
  });

  it("makes a marker that is the same for one address and day, differs otherwise, and does not contain the address", async () => {
    const a = await markerFor("salt-monday", "203.0.113.7");
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await markerFor("salt-monday", "203.0.113.7")).toBe(a);
    expect(await markerFor("salt-monday", "203.0.113.8")).not.toBe(a);
    expect(await markerFor("salt-tuesday", "203.0.113.7")).not.toBe(a);
  });

  it("marks an IPv6 address by its /64, however it is written, and an IPv4 address whole", async () => {
    const a = await markerFor("salt", "2001:db8:1:2::1");
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    for (const same of ["2001:db8:1:2:ffff:eeee:dddd:cccc", "2001:0DB8:0001:0002:0:0:0:1", "2001:db8:1:2::"]) expect(await markerFor("salt", same)).toBe(a);
    for (const other of ["2001:db8:1:3::1", "2001:db8::1", "2001:db8:1:2::1".replace("2001", "2002")]) expect(await markerFor("salt", other)).not.toBe(a);
    expect(await markerFor("other-salt", "2001:db8:1:2::1")).not.toBe(a);
    // IPv4 as before: each address its own marker.
    expect(await markerFor("salt", "203.0.113.7")).not.toBe(await markerFor("salt", "203.0.113.8"));
    // Anything that is not a plain IPv6 address is marked whole, as before.
    for (const odd of ["unknown", "", "::ffff:203.0.113.7", "1:2:3", "1::2::3", "2001:db8:1:2::1%eth0", "g::1", "1:2:3:4:5:6:7:8:9"]) {
      const m = await markerFor("salt", odd);
      expect(m).toMatch(/^[0-9a-f]{16}$/);
      expect(m).not.toBe(a);
    }
    expect(await markerFor("salt", "::ffff:203.0.113.7")).not.toBe(await markerFor("salt", "::ffff:203.0.113.8"));
  });

  it("counts a repeat against the limits, so resending is not free", () => {
    for (let i = 0; i < 5; i++) intake.addOutcomes([call()], "1.2.3.4");
    expect(rows.count("c:W9XYZ 1.2.3.4", Math.floor(now / HOUR))).toBe(5);
  });

  const send = (n: number, from1: string, ip: string, from = 0) => {
    let accepted = 0;
    let last;
    for (let i = 0; i < n; i += 50) {
      const body = Array.from({ length: Math.min(50, n - i) }, (_, j) => call({ call: from1, t: nowS() - 1000 - from - i - j }));
      last = intake.addOutcomes(body, ip);
      accepted += last.accepted;
    }
    return { accepted, last: last! };
  };

  it("stops one callsign at 200 records an hour, and starts again in the next hour", () => {
    const first = send(210, "W9XYZ", "1.2.3.4");
    expect(first.accepted).toBe(200);
    expect(first.last.error).toMatchObject({ status: 429, why: expect.stringContaining("200") });
    expect(first.last.refused).toHaveLength(10);
    // Another callsign behind the same address is not held back by it.
    expect(send(10, "Q9ZZZ", "1.2.3.4").accepted).toBe(10);

    now += HOUR;
    expect(send(10, "W9XYZ", "1.2.3.4", 500)).toMatchObject({ accepted: 10, last: { refused: [] } });
  });

  // A 429 refuses only the records over a limit; the rest of the batch is judged on its own.
  it("on a 429, still takes the records in the same batch that are under their limits", () => {
    send(200, "W9XYZ", "1.2.3.4");
    const mixed = [call({ call: "W9XYZ", t: nowS() - 5000 }), call({ call: "Q9ZZZ", t: nowS() - 5001 })];
    const got = intake.addOutcomes(mixed, "1.2.3.4");
    expect(got).toMatchObject({ accepted: 1, refused: [{ i: 0, why: expect.stringContaining("200") }], error: { status: 429 } });
  });

  it("stops one address at 600 records an hour whatever the callsigns, and starts again in the next hour", () => {
    const calls = ["Q1AAA", "Q2AAA", "Q3AAA", "Q4AAA"];
    let accepted = 0;
    for (const from of calls.slice(0, 3)) accepted += send(200, from, "1.2.3.4").accepted;
    expect(accepted).toBe(600);
    const over = send(5, calls[3]!, "1.2.3.4");
    expect(over).toMatchObject({ accepted: 0, last: { error: { status: 429, why: expect.stringContaining("600") } } });
    // Another address is its own count.
    expect(send(5, calls[3]!, "5.6.7.8").accepted).toBe(5);

    now += HOUR;
    expect(send(5, calls[3]!, "1.2.3.4", 500).accepted).toBe(5);
  }, 60_000);

  it("forgets an address once its hour is over", () => {
    intake.addOutcomes([call()], "1.2.3.4");
    expect([...rows.counts.keys()].some((k) => k.includes("1.2.3.4"))).toBe(true);
    now += HOUR;
    intake.addOutcomes([call({ t: nowS() - 5 })], "5.6.7.8");
    expect([...rows.counts.keys()].some((k) => k.includes("1.2.3.4"))).toBe(false);
  });

  it("forgets an address on the hour and a day's salt at midnight even when nothing more is sent", () => {
    const day = Math.floor(now / 86_400_000);
    rows.salts.set(day, "today");
    intake.addOutcomes([call()], "1.2.3.4");
    intake.score({ v: 1, call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets: [], keep: false }, "1.2.3.4");
    // Nothing is due yet: the hour and the day are still running.
    const next = intake.sweep();
    expect(next).toBe((Math.floor(now / HOUR) + 1) * HOUR);
    expect(rows.counts.size).toBeGreaterThan(0);
    expect(rows.salts.has(day)).toBe(true);

    // The next hour starts and nobody sends anything; the clean-up runs on its own.
    now = (day + 1) * 86_400_000;
    expect(intake.sweep()).toBe(now + HOUR);
    expect(rows.counts.size).toBe(0);
    expect(rows.salts.size).toBe(0);
  });

  it("drops a score copy after eight days unless a call followed it within three minutes", () => {
    const ask = (band: string) => intake.score({ v: 1, call: "W9XYZ", grid: "EN52", band, mode: "FT8", targets: ["QA1XYZ"], keep: true }, "1.2.3.4");
    ask("20m"); // a call follows this one
    ask("15m"); // nothing follows this one
    const asked = now;
    now += 60_000;
    ask("20m"); // the call below was made before this one, so it is not what the call is checked against
    now = asked + 900_000;
    expect(intake.addOutcomes([call({ t: asked / 1000 + 30 })], "1.2.3.4").accepted).toBe(1);

    // A record may arrive up to seven days late, so nothing goes before then.
    now = asked + 7.9 * 86_400_000;
    intake.sweep();
    expect(rows.notes.map((n) => n.note.band)).toEqual(["20m", "15m", "20m"]);

    now = asked + 8.1 * 86_400_000;
    intake.sweep();
    expect(rows.notes.map((n) => [n.note.band, n.at])).toEqual([["20m", asked]]);
  });

  it("reads records back in order, a page at a time", () => {
    intake.addOutcomes([call(), call({ dx: "K1ABC" }), call({ dx: "QL1XYZ" })], "1.2.3.4");
    const page = intake.listOutcomes(0, 2);
    expect(page.map((r) => r.record.dx)).toEqual(["QA1XYZ", "K1ABC"]);
    expect(intake.listOutcomes(page.at(-1)!.id, 2).map((r) => r.record.dx)).toEqual(["QL1XYZ"]);
  });
});

describe("taking a station's description in", () => {
  it("keeps each declaration with the time it came", () => {
    expect(intake.setStation(station(), "1.2.3.4")).toEqual({});
    const first = now;
    now += 1000;
    expect(intake.setStation(station({ powerW: 5 }), "1.2.3.4")).toEqual({});
    expect(intake.listStations()).toEqual([{ at: first, record: station() }, { at: now, record: station({ powerW: 5 }) }]);
  });

  it("refuses a bad one with the reason", () => {
    expect(intake.setStation(station({ powerW: -1 }), "1.2.3.4")).toEqual({ error: { status: 400, why: expect.stringMatching(/^powerW: /) } });
    expect(intake.listStations()).toEqual([]);
  });

  it("stops one address at 20 an hour", () => {
    for (let i = 0; i < 20; i++) expect(intake.setStation(station(), "1.2.3.4")).toEqual({});
    expect(intake.setStation(station(), "1.2.3.4").error).toMatchObject({ status: 429 });
    now += HOUR;
    expect(intake.setStation(station(), "1.2.3.4")).toEqual({});
  });
});

describe("a score request", () => {
  const ask = (extra: Record<string, unknown> = {}) => ({ v: 1, call: "KD9TAW", grid: "EN52", band: "20m", mode: "FT8", targets: ["K1ABC", "QA1XYZ"], keep: false, ...extra });

  it("is answered, while the score is being learned, with every station hidden and the credit line", () => {
    const r = checkScore(ask());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(scoreReply(r.request, 1_800_000_000, [{ h: 0.4, basis: "own" }, null]).reply).toEqual({
      v: 1, asOf: 1_800_000_000, ttl: 120, me: null,
      scores: [{ call: "K1ABC", p: null, show: false }, { call: "QA1XYZ", p: null, show: false }],
      attribution: "Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.",
    });
  });

  it("is answered, once the score is frozen, with a chance of a contact, shown or hidden by the fixed rule", () => {
    const r = checkScore(ask());
    if (!r.ok) throw new Error(r.why);
    // contact = logistic(a + b * logit(h)). With a = 0 and b = 1 it is h itself.
    const contact = { own: [0, 1], area: [-1, 1] };
    const { reply, kept } = scoreReply(r.request, 1_800_000_000, [{ h: 0.4, basis: "own" }, { h: 0.5, basis: "area" }], contact);
    expect(reply.scores[0]).toEqual({ call: "K1ABC", p: expect.closeTo(0.4, 5), show: shows("KD9TAW", "K1ABC") });
    expect(reply.scores[1]!.p).toBeCloseTo(1 / (1 + Math.E), 5);
    expect(kept[1]).toMatchObject({ call: "QA1XYZ", h: 0.5, basis: "area", show: shows("KD9TAW", "QA1XYZ") });
    // No estimate, no score, whatever the phase.
    expect(scoreReply(r.request, 1_800_000_000, [null, null], contact).reply.scores.map((x) => x.p)).toEqual([null, null]);
  });

  it("reads the frozen curve from a setting, and takes anything else as not frozen", () => {
    expect(parseContact('{"v":1,"own":[0.1,0.9],"area":[-0.2,0.8],"fittedAt":1800000000,"calls":300}')).toEqual({ own: [0.1, 0.9], area: [-0.2, 0.8] });
    for (const bad of [undefined, "", "not json", "{}", '{"own":[1],"area":[1,2]}', '{"own":[1,"2"],"area":[1,2]}']) expect(parseContact(bad)).toBeUndefined();
  });

  // Decisions 21 and 32: the server, not the client, fixes which stations an operator is
  // not shown, and a station stays on its side for good.
  it("hides about half the stations from an operator, the same ones every time, and not the same ones from everyone", () => {
    const stations = Array.from({ length: 2000 }, (_, i) => `Q${i % 10}${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(65 + (Math.floor(i / 676) % 26))}`);
    const mine = stations.map((s) => shows("KD9TAW", s));
    const shown = mine.filter(Boolean).length / stations.length;
    expect(shown).toBeGreaterThan(0.45);
    expect(shown).toBeLessThan(0.55);
    expect(stations.map((s) => shows("KD9TAW", s))).toEqual(mine);
    // The same station signing portable, or from another country, is the same station.
    expect(stations.slice(0, 200).map((s) => [shows("KD9TAW", `${s}/P`), shows("KD9TAW", `VP9/${s}`)])).toEqual(mine.slice(0, 200).map((m) => [m, m]));
    const same = stations.filter((s, i) => shows("W9XYZ", s) === mine[i]).length / stations.length;
    expect(same).toBeGreaterThan(0.45);
    expect(same).toBeLessThan(0.55);
  });

  it("needs to be told whether to keep a copy", () => {
    expect(why(checkScore(ask({ keep: true })))).toBe("accepted");
    expect(why(checkScore(ask({ keep: undefined })))).toMatch(/^keep: /);
    expect(why(checkScore(ask({ keep: "yes" })))).toMatch(/^keep: /);
  });

  it("takes up to 250 targets and refuses more, with the same why as any other bad list", () => {
    const targets = Array.from({ length: 251 }, (_, i) => `Q1A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`);
    expect(why(checkScore(ask({ targets: targets.slice(0, 101) })))).toBe("accepted");
    expect(why(checkScore(ask({ targets: targets.slice(0, 250).map((call, i) => (i % 2 ? { call, snr: -20 } : call)) })))).toBe("accepted");
    expect(why(checkScore(ask({ targets })))).toBe(BAD_ITEM);
    expect(why(checkScore(ask({ targets: [] })))).toBe("accepted");
  });

  // The program's name/version is checked as an outcome record's `app` is, and kept with the request.
  it("keeps the program that sent it, checked as an outcome record's app; none when not sent", () => {
    expect(checkScore(ask({ app: "nexus/1.26.1" }))).toEqual({ ok: true, request: { ...ask(), app: "nexus/1.26.1" } });
    expect(checkScore(ask({ app: null }))).toEqual({ ok: true, request: ask() });
    expect(checkScore(ask())).toEqual({ ok: true, request: ask() });
    for (const app of ["", "x".repeat(41), 3, "caf\u00e9/1"]) expect(why(checkScore(ask({ app })))).toBe("app: must be null or 1 to 40 printable characters");
  });

  it.each([
    ["v", { v: 0 }],
    ["call", { call: "" }],
    ["grid", { grid: "nowhere" }],
    ["band", { band: 20 }],
    ["mode", { mode: "SSB" }],
    ["targets", { targets: "K1ABC" }],
    ["targets", { targets: ["K1ABC", 7] }],
    ["targets", { targets: ["K1ABC", "not a call"] }],
  ] as [string, Record<string, unknown>][])("refuses a bad %s (%j)", (field, extra) => {
    expect(why(checkScore(ask(extra)))).toMatch(new RegExp(`^${field}: `));
  });

  it("refuses keys it does not know", () => {
    expect(why(checkScore(ask({ snr: -5 })))).toBe("snr: not a known field");
  });

  // Decision 117: an item is a callsign, or {call, snr} with the operator's own decode strength.
  it("takes callsigns, {call, snr} objects, and the two mixed", () => {
    const got = checkScore(ask({ targets: [{ call: "K1ABC", snr: -12 }, "QA1XYZ", { call: "QL1AA", snr: null }, { call: "QK2BB" }, { call: "QL3CC", snr: 60 }, { call: "Q1AW", snr: -40 }] }));
    expect(got).toEqual({ ok: true, request: {
      v: 1, call: "KD9TAW", grid: "EN52", band: "20m", mode: "FT8", keep: false,
      targets: ["K1ABC", "QA1XYZ", "QL1AA", "QK2BB", "QL3CC", "Q1AW"], snr: [-12, null, null, null, 60, -40],
    } });
    expect(checkScore(ask({ targets: [{ call: "K1ABC", snr: 3 }, { call: "QA1XYZ", snr: 0 }] }))).toMatchObject({ ok: true, request: { targets: ["K1ABC", "QA1XYZ"], snr: [3, 0] } });
  });

  it("gives a request with no dB the same shape as before", () => {
    expect(checkScore(ask())).toEqual({ ok: true, request: ask() });
    expect(checkScore(ask({ targets: [{ call: "K1ABC" }, { call: "QA1XYZ", snr: null }] }))).toEqual({ ok: true, request: ask() });
  });

  const BAD_ITEM = "targets: must be a list of at most 250 items, each a callsign in capitals or {call, snr} with snr a whole number from -40 to 60";
  it.each([
    ["a decimal", { call: "K1ABC", snr: -12.5 }],
    ["a number as text", { call: "K1ABC", snr: "-12" }],
    ["below -40", { call: "K1ABC", snr: -41 }],
    ["above 60", { call: "K1ABC", snr: 61 }],
    ["true", { call: "K1ABC", snr: true }],
    ["another key", { call: "K1ABC", snr: -12, age: 30 }],
    ["no call", { snr: -12 }],
    ["a bad call", { call: "k1abc", snr: -12 }],
    ["a list", ["K1ABC", -12]],
    ["null", null],
  ] as [string, unknown][])("refuses the whole request for one item with %s", (_, item) => {
    expect(why(checkScore(ask({ targets: ["QA1XYZ", { call: "QL1AA", snr: -3 }, item] })))).toBe(BAD_ITEM);
  });

  it("takes up to 250 items as objects, and the longest such request fits in a body", () => {
    const targets = Array.from({ length: 251 }, (_, i) => ({ call: `Q1A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, snr: -24 + (i % 40) }));
    expect(why(checkScore(ask({ targets: targets.slice(0, 250) })))).toBe("accepted");
    expect(why(checkScore(ask({ targets })))).toBe(BAD_ITEM);
    const longest = ask({ app: "x".repeat(40), targets: Array.from({ length: 250 }, () => ({ call: "Q1ABC/QRP/P", snr: -40 })) });
    expect(why(checkScore(longest))).toBe("accepted");
    expect(JSON.stringify(longest).length).toBeLessThan(MAX_BODY_BYTES);
  });

  // contact = logistic(a + b * logit(h) + c * dB / 10) where the request carried a dB, and
  // today's form where it did not.
  it("uses the dB in the frozen step when the curve has a dB term and the request carried one", () => {
    const r = checkScore(ask({ targets: [{ call: "K1ABC", snr: -10 }, "QA1XYZ"] }));
    if (!r.ok) throw new Error(r.why);
    const contact = { own: [0, 1], area: [0, 1], snr: { own: [0.5, 1, 2], area: [0, 1, 2] } };
    const est = [{ h: 0.5, basis: "own" as const }, { h: 0.5, basis: "own" as const }];
    const { reply } = scoreReply(r.request, 1_800_000_000, est, contact);
    // logit(0.5) = 0: K1ABC is logistic(0.5 + 2 * -1), QA1XYZ (no dB) logistic(0).
    expect(reply.scores[0]!.p).toBeCloseTo(1 / (1 + Math.exp(1.5)), 9);
    expect(reply.scores[1]!.p).toBeCloseTo(0.5, 9);
    // No dB term in the curve: today's form for everyone.
    expect(scoreReply(r.request, 1_800_000_000, est, { own: [0, 1], area: [0, 1] }).reply.scores[0]!.p).toBeCloseTo(0.5, 9);
  });

  it("reads a frozen curve with a dB term, and takes a malformed one as not frozen", () => {
    expect(parseContact('{"v":1,"own":[0.1,0.9],"area":[-0.2,0.8],"snr":{"own":[0.1,0.9,0.4],"area":[-0.2,0.8,0.4]}}')).toEqual({
      own: [0.1, 0.9], area: [-0.2, 0.8], snr: { own: [0.1, 0.9, 0.4], area: [-0.2, 0.8, 0.4] },
    });
    for (const bad of ['{"own":[1,2],"area":[1,2],"snr":{"own":[1,2],"area":[1,2,3]}}', '{"own":[1,2],"area":[1,2],"snr":null}', '{"own":[1,2],"area":[1,2],"snr":{"own":[1,2,"3"],"area":[1,2,3]}}']) {
      expect(parseContact(bad)).toBeUndefined();
    }
  });
});

describe("answering a score request", () => {
  const ask = (extra: Record<string, unknown> = {}) => ({ v: 1, call: "KD9TAW", grid: "EN52", band: "20m", mode: "FT8", targets: ["K1ABC", "QA1XYZ"], keep: true, ...extra });

  // Decision 31: the test trusts this copy, not the score an outcome record claims.
  it("keeps its own copy of what it answered when asked to", () => {
    const { reply } = intake.score(ask(), "1.2.3.4");
    expect(reply).toMatchObject({ asOf: nowS(), scores: [{ call: "K1ABC", p: null }, { call: "QA1XYZ", p: null }] });
    expect(intake.listScores(0, 10)).toEqual([{ id: 1, at: now, note: { call: "KD9TAW", band: "20m", mode: "FT8", scores: [
      { call: "K1ABC", p: null, show: false, h: null, basis: null, version: 0 }, { call: "QA1XYZ", p: null, show: false, h: null, basis: null, version: 0 },
    ] } }]);
  });

  it("keeps the program that sent the request with its copy, and nothing when it named none", () => {
    intake.score(ask({ call: "Q0TEST", app: "nexus/1.26.1" }), "1.2.3.4");
    intake.score(ask({ call: "Q0TEST" }), "1.2.3.4");
    intake.score(ask({ call: "Q0TEST", app: null }), "1.2.3.4");
    const [named, none, nulled] = intake.listScores(0, 10).map((s) => s.note);
    expect(named).toMatchObject({ call: "Q0TEST", app: "nexus/1.26.1" });
    expect(Object.keys(named!)).toEqual(["call", "band", "mode", "app", "scores"]);
    for (const note of [none, nulled]) expect(Object.keys(note!)).toEqual(["call", "band", "mode", "scores"]);
  });

  it("keeps, with its copy, how likely it thought each station was to hear the operator and on what basis", () => {
    intake.score(ask(), "1.2.3.4", [{ h: 0.31, basis: "own" }, { h: 0.12, basis: "area" }]);
    expect(intake.listScores(0, 10)[0]!.note.scores).toEqual([
      { call: "K1ABC", p: null, show: false, h: 0.31, basis: "own", version: 0 }, { call: "QA1XYZ", p: null, show: false, h: 0.12, basis: "area", version: 0 },
    ]);
  });

  // The estimates come from the bridge, which holds the one feed connection. A request
  // has to be valid and within the hour's limit before the bridge is asked anything.
  it("admits a request, counting it, before anything is worked out for it", () => {
    expect(intake.admitScore(ask({ band: 20 }), "1.2.3.4").error).toMatchObject({ status: 400 });
    for (let i = 0; i < 240; i++) expect(intake.admitScore(ask(), "1.2.3.4").request).toMatchObject({ call: "KD9TAW" });
    expect(intake.admitScore(ask(), "1.2.3.4").error).toMatchObject({ status: 429 });
    expect(rows.notes).toEqual([]);
    const { request } = intake.admitScore(ask(), "5.6.7.8");
    expect(intake.answerScore(request!, [{ h: 0.2, basis: "own" }, null]).scores).toHaveLength(2);
    expect(intake.listScores(0, 10)[0]!.note.scores[0]).toMatchObject({ h: 0.2, basis: "own" });
  });

  it("keeps the inputs behind each estimate in its copy, and never puts them in the reply", () => {
    const reply = intake.score(ask(), "1.2.3.4", [{ h: 0.31, basis: "own", x: [-1.5, -2, 0.25] }, null]).reply!;
    expect(intake.listScores(0, 10)[0]!.note.scores[0]).toMatchObject({ h: 0.31, x: [-1.5, -2, 0.25] });
    expect(JSON.stringify(reply)).not.toContain("-1.5");
  });

  // Decision 117: the dB is kept with its entry, and only where one was sent.
  it("keeps the dB sent with each station in its copy, and never puts it in the reply", () => {
    const reply = intake.score(ask({ targets: [{ call: "K1ABC", snr: -17 }, "QA1XYZ", { call: "QL1AA", snr: null }] }), "1.2.3.4", [{ h: 0.31, basis: "own", x: [1, 2] }, null, null]).reply!;
    expect(intake.listScores(0, 10)[0]!.note.scores).toEqual([
      { call: "K1ABC", p: null, show: false, h: 0.31, basis: "own", x: [1, 2], snr: -17, version: 0 },
      { call: "QA1XYZ", p: null, show: false, h: null, basis: null, version: 0 },
      { call: "QL1AA", p: null, show: false, h: null, basis: null, version: 0 },
    ]);
    expect(JSON.stringify(reply)).not.toContain("-17");
  });

  it("answers a request with a dB exactly as the same request without one", () => {
    const est = [{ h: 0.31, basis: "own" as const }, { h: 0.12, basis: "area" as const }];
    const plain = JSON.stringify(intake.score(ask(), "1.2.3.4", est).reply);
    const withDb = JSON.stringify(intake.score(ask({ targets: [{ call: "K1ABC", snr: -12 }, { call: "QA1XYZ", snr: 3 }] }), "1.2.3.4", est).reply);
    expect(withDb).toBe(plain);
  });

  it("keeps no dB for an operator who only takes scores", () => {
    expect(intake.score(ask({ keep: false, targets: [{ call: "K1ABC", snr: -12 }] }), "1.2.3.4").reply).toBeDefined();
    expect(rows.notes).toEqual([]);
  });

  it("keeps nothing about an operator who only takes scores", () => {
    expect(intake.score(ask({ keep: false }), "1.2.3.4").reply).toBeDefined();
    expect(rows.notes).toEqual([]);
    expect(JSON.stringify(rows.notes)).not.toContain("1.2.3.4");
  });

  it("refuses a bad request, and more than 240 an hour from one address", () => {
    expect(intake.score(ask({ band: 20 }), "1.2.3.4").error).toMatchObject({ status: 400, why: expect.stringMatching(/^band: /) });
    for (let i = 0; i < 240; i++) expect(intake.score(ask({ keep: false }), "1.2.3.4").error).toBeUndefined();
    expect(intake.score(ask(), "1.2.3.4").error).toMatchObject({ status: 429 });
    expect(rows.notes).toEqual([]);
    expect(intake.score(ask(), "5.6.7.8").error).toBeUndefined();
    now += HOUR;
    expect(intake.score(ask(), "1.2.3.4").error).toBeUndefined();
  });
});

describe("reading a request body", () => {
  const post = (body: string) => new Request("https://example.test/", { method: "POST", body });

  it("gives back the JSON", async () => {
    expect(await readCapped(post('{"a":1}'), 100)).toEqual({ json: { a: 1 } });
  });

  it("refuses a body over the limit with 413, and one that is not JSON with 400", async () => {
    expect(await readCapped(post(JSON.stringify({ a: "x".repeat(200) })), 100)).toMatchObject({ error: { status: 413 } });
    expect(await readCapped(post("{nope"), 100)).toMatchObject({ error: { status: 400 } });
    expect(await readCapped(new Request("https://example.test/", { method: "POST" }), 100)).toMatchObject({ error: { status: 400 } });
  });
});

// Decision 121: the operator's own callsign must be shaped as an amateur callsign can be
// (ITU Radio Regulations, Article 19): some part between slashes ends in a letter, does not
// start with two digits, has a digit second, third or fourth, and has no run of six digits;
// the base is the longest such part. `dx` and `targets` keep the looser rule.
describe("the operator's own callsign", () => {
  const WHY = "call: must be an amateur callsign in capitals, at most 11 characters";
  const ask = { v: 1, call: "KD9TAW", grid: "EN52", band: "20m", mode: "FT8", targets: [], keep: false };
  const all = (c: string) => [why(checkOutcome(call({ call: c }), nowS())), why(checkStation(station({ call: c }))), why(checkScore({ ...ask, call: c }))];

  it.each([
    ["digits, letters, digits", "14QQ999"],
    ["a letter, six digits, two letters", "Q999999QQ"],
    ["ends in a digit", "K1ABC1"],
    ["starts with two digits", "11ABC"],
    ["no digit in the second to fourth place", "KABC1D"],
    ["a run of six digits", "K1A123456B"],
    ["only a letter after a single digit, too short", "K1"],
    ["a bad base behind a good prefix", "VE3/14QQ999"],
    ["lower case", "k1abc"],
  ])("refuses %s (%s) on every route", (_, c) => {
    expect(all(c)).toEqual([WHY, WHY, WHY]);
  });

  it.each(["Q0TEST", "Q0TEST/P", "VE3/Q0TEST", "Q0TEST/MM", "Q0TEST/QRP", "PJ4/K1ABC", "K1ABC/3", "K4X", "YW18FIFA", "I20000X", "KD9TAW", "4X1AB", "3DA0AB", "VE3/K1A", "KH6/K4X", "K1A/QRPP", "VK9X/W1AW"])(
    "accepts %s on every route",
    (c) => {
      expect(all(c)).toEqual(["accepted", "accepted", "accepted"]);
    },
  );

  // The base is the longest part shaped as an amateur callsign, the later on a tie (in the
  // ITU and CEPT form a prefix goes before the callsign); with no such part, the longest.
  it.each([
    ["VE3/K1A", "K1A"], ["KH6/K4X", "K4X"], ["K1A/QRPP", "K1A"], ["VK9X/W1AW", "W1AW"],
    ["K1ABC/P", "K1ABC"], ["VE3/K1ABC", "K1ABC"], ["K1ABC/VE3", "K1ABC"], ["DL/G4ABC/P", "G4ABC"], ["KD9TAW", "KD9TAW"],
  ])("stores %s as %s, on records and stations", (c, stored) => {
    const r = checkOutcome(call({ call: c }), nowS());
    const st = checkStation(station({ call: c }));
    expect([r.ok && r.record.call, st.ok && st.record.call]).toEqual([stored, stored]);
  });

  it("leaves the stations called and the stations to score to today's rule", () => {
    expect(why(checkOutcome(call({ dx: "14QQ999" }), nowS()))).toBe("accepted");
    expect(why(checkScore({ ...ask, targets: ["14QQ999", { call: "Q999999QQ", snr: -3 }] }))).toBe("accepted");
  });
});

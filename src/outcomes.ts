// The Durable Object around the intake: the storage for what clients send in.

import { DurableObject } from "cloudflare:workers";
import { Intake, canonical, markerFor, parseContact, type Estimate, type IntakeRows, type ScoreRequest, type Outcome, type ScoreNote, type Station } from "./intake";

export class Outcomes extends DurableObject<Env> {
  private intake: Intake;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    // Nothing proves a callsign, so nothing is keyed by one: a row is a repeat only when
    // every field is the same, and no row is ever replaced.
    sql.exec("CREATE TABLE IF NOT EXISTS outcome_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, sender TEXT, record TEXT UNIQUE)");
    sql.exec("CREATE TABLE IF NOT EXISTS station_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, record TEXT UNIQUE)");
    sql.exec("CREATE TABLE IF NOT EXISTS score_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, note TEXT)");
    // One random value a day, deleted when the day is over, so that the markers made from
    // it cannot be traced back to an address afterwards.
    sql.exec("CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt TEXT)");
    // The only place an address is ever written, and only until its hour is over.
    sql.exec("CREATE TABLE IF NOT EXISTS counts (hour INTEGER, key TEXT, n INTEGER, PRIMARY KEY (hour, key))");

    const rows: IntakeRows = {
      insertOutcome: (at, r, from) =>
        sql.exec("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, ?, ?) RETURNING id", at, from, canonical(r)).toArray().length > 0,
      putStation: (at, r) => void sql.exec("INSERT OR IGNORE INTO station_rows (at, record) VALUES (?, ?)", at, canonical(r)),
      count: (key, hour) => sql.exec<{ n: number }>("SELECT n FROM counts WHERE hour = ? AND key = ?", hour, key).toArray()[0]?.n ?? 0,
      bump: (key, hour) =>
        void sql.exec("INSERT INTO counts (hour, key, n) VALUES (?, ?, 1) ON CONFLICT (hour, key) DO UPDATE SET n = n + 1", hour, key),
      dropCountsBefore: (hour) => void sql.exec("DELETE FROM counts WHERE hour < ?", hour),
      dropSaltsBefore: (day) => void sql.exec("DELETE FROM salts WHERE day < ?", day),
      outcomesAfter: (id, limit) =>
        sql.exec<{ id: number; at: number; sender: string; record: string }>("SELECT id, at, sender, record FROM outcome_rows WHERE id > ? ORDER BY id LIMIT ?", id, limit)
          .toArray()
          .map((r) => ({ id: r.id, at: r.at, from: r.sender, record: JSON.parse(r.record) as Outcome })),
      stations: () =>
        sql.exec<{ at: number; record: string }>("SELECT at, record FROM station_rows ORDER BY id")
          .toArray()
          .map((r) => ({ at: r.at, record: JSON.parse(r.record) as Station })),
      insertScore: (at, note) => void sql.exec("INSERT INTO score_rows (at, note) VALUES (?, ?)", at, JSON.stringify(note)),
      scoresAfter: (id, limit) =>
        sql.exec<{ id: number; at: number; note: string }>("SELECT id, at, note FROM score_rows WHERE id > ? ORDER BY id LIMIT ?", id, limit)
          .toArray()
          .map((r) => ({ id: r.id, at: r.at, note: JSON.parse(r.note) as ScoreNote })),
    };
    this.intake = new Intake({ now: Date.now, rows, contact: parseContact(env.CONTACT_CURVE) });
    // Requests alone would leave the last hour's addresses and the last day's salt in place
    // for as long as nobody sends anything, so an alarm clears them on every hour.
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(this.intake.sweep());
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.setAlarm(this.intake.sweep());
  }

  async addOutcomes(records: unknown, ip: string) {
    return this.intake.addOutcomes(records, ip, await markerFor(this.todaysSalt(), ip));
  }

  private todaysSalt(): string {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(Date.now() / 86_400_000);
    sql.exec("DELETE FROM salts WHERE day < ?", day);
    const made = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    sql.exec("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", day, made);
    return sql.exec<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", day).one().salt;
  }

  setStation(record: unknown, ip: string) {
    return this.intake.setStation(record, ip);
  }

  listOutcomes(after: number, limit: number) {
    return this.intake.listOutcomes(after, limit);
  }

  listStations() {
    return this.intake.listStations();
  }

  admitScore(json: unknown, ip: string) {
    return this.intake.admitScore(json, ip);
  }

  answerScore(request: ScoreRequest, estimates: Estimate[]) {
    return this.intake.answerScore(request, estimates);
  }

  listScores(after: number, limit: number) {
    return this.intake.listScores(after, limit);
  }
}

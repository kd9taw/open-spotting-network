// The RBN summaries' maker, tools/rbn-summaries.mjs: a Reverse Beacon Network daily file in,
// one day's per-station figures out, by skimmer (the receiver) and by spotted station (the
// sender). Every callsign here is made up (Q prefix); every file is made up.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateRawSync, gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { readRbnTsv, rbnTsv } from "./rbn-summaries.mjs";

const dir = mkdtempSync(join(tmpdir(), "rbn-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A one-file zip, as RBN publishes them: deflated, sizes in the central directory. */
function zip(name: string, text: string): Buffer {
  const data = Buffer.from(text), packed = deflateRawSync(data), crc = crc32(data), n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0), local.writeUInt16LE(20, 4), local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14), local.writeUInt32LE(packed.length, 18), local.writeUInt32LE(data.length, 22), local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0), central.writeUInt16LE(20, 4), central.writeUInt16LE(20, 6), central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16), central.writeUInt32LE(packed.length, 20), central.writeUInt32LE(data.length, 24), central.writeUInt16LE(n.length, 28);
  const cdAt = local.length + n.length + packed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0), end.writeUInt16LE(1, 8), end.writeUInt16LE(1, 10), end.writeUInt32LE(central.length + n.length, 12), end.writeUInt32LE(cdAt, 16);
  return Buffer.concat([local, n, packed, central, n, end]);
}
const HEAD = "callsign,de_pfx,de_cont,freq,band,dx,dx_pfx,dx_cont,mode,db,date,speed,tx_mode";
const row = (skimmer: string, dx: string, db: number, o: { band?: string; mode?: string; tx?: string; at?: string; de?: string; dxp?: string } = {}) =>
  [skimmer, o.de ?? "K", "NA", "14025.0", o.band ?? "20m", dx, o.dxp ?? "DL", "EU", o.mode ?? "CQ", db, o.at ?? "2026-11-24 10:00:00", 25, o.tx ?? "CW"].join(",");
const CALL = /Q[0-9][A-Z]/;
const make = (files: string[], out: string) => execFileSync(process.execPath, [resolve("tools/rbn-summaries.mjs"), out, ...files], { stdio: ["ignore", "pipe", "pipe"] }).toString();

describe("the RBN summaries' format", () => {
  it("round trip: the rows written are the rows read, both sides", () => {
    const rows = [
      { day: "2026-11-24", band: "20m", call: "Q1AA", pfx: "K", otherPfx: "DL", n: 3, others: 2, dbMed: 14.5 },
      { day: "2026-11-24", band: "160m", call: "Q2BB", pfx: "JA", otherPfx: "UA9", n: 1, others: 1, dbMed: -2 },
    ];
    for (const side of ["receivers", "senders"] as const) expect(readRbnTsv(side, rbnTsv(side, rows))).toEqual(rows);
    expect(rbnTsv("receivers", rows).split("\n")[0]).toBe("day\tband\trx_call\trx_pfx\ttx_pfx\tn\tsenders\tdb_med");
    expect(rbnTsv("receivers", rows).split("\n")[1]).toBe("2026-11-24\t20m\tQ1AA\tK\tDL\t3\t2\t14.5");
    expect(rbnTsv("senders", rows).split("\n")[2]).toBe("2026-11-24\t160m\tQ2BB\tJA\tUA9\t1\t1\t-2");
    expect(rbnTsv("senders", rows).split("\n")[0]).toBe("day\tband\ttx_call\ttx_pfx\trx_pfx\tn\treceivers\tdb_med");
  });
});

describe("the maker: an RBN daily file to the day's two summaries", () => {
  const lines = [
    HEAD,
    row("Q1AA-1", "Q5EE", 10),
    row("Q1AA-2", "Q5EE", 20), // a second skimmer of the same station: one receiver
    row("Q1AA-1", "Q6FF", 31),
    row("Q2BB", "Q5EE", 7, { de: "K" }),
    row("Q2BB", "Q5EE", 9, { mode: "BEACON" }),
    row("Q2BB", "Q5EE", 40, { tx: "RTTY" }), // not CW: skipped
    row("Q2BB", "Q6FF", 40, { mode: "NCDXF B" }), // an NCDXF beacon: skipped
    row("Q2BB", "Q6FF", 40, { band: "2m" }), // not a card band: skipped
    row("Q2BB", "Q6FF", 40, { at: "2026-11-25 00:00:01" }), // another day's row: skipped
    "Q2BB,K,NA,14025.0,20m,Q6FF", // short: skipped
    row("Q3CC", "Q6FF/P", 12, { de: "VE", dxp: "DL" }),
  ];

  it("keeps CW spots on card bands, skips NCDXF beacons, short rows and other days, and prints counts only", () => {
    const file = join(dir, "20261124.zip");
    writeFileSync(file, zip("20261124.csv", lines.join("\n") + "\n"));
    const out = make([file], join(dir, "out"));
    expect(out).not.toMatch(CALL);
    expect(JSON.parse(out)).toMatchObject({ "2026-11-24": { rows: 10, short: 1, notCw: 1, ncdxf: 1, otherBand: 1, otherDay: 1, kept: 6 } });
    const read = (side: "receivers" | "senders") => readRbnTsv(side, gunzipSync(readFileSync(join(dir, "out", "rbn", "stations", "2026-11", `2026-11-24.${side}.tsv.gz`))).toString());
    expect(read("receivers")).toEqual([
      { day: "2026-11-24", band: "20m", call: "Q1AA", pfx: "K", otherPfx: "DL", n: 3, others: 2, dbMed: 20 },
      { day: "2026-11-24", band: "20m", call: "Q2BB", pfx: "K", otherPfx: "DL", n: 2, others: 1, dbMed: 8 },
      { day: "2026-11-24", band: "20m", call: "Q3CC", pfx: "VE", otherPfx: "DL", n: 1, others: 1, dbMed: 12 },
    ]);
    expect(read("senders")).toEqual([
      { day: "2026-11-24", band: "20m", call: "Q5EE", pfx: "DL", otherPfx: "K", n: 4, others: 2, dbMed: 9.5 },
      { day: "2026-11-24", band: "20m", call: "Q6FF", pfx: "DL", otherPfx: "K", n: 1, others: 1, dbMed: 31 },
      { day: "2026-11-24", band: "20m", call: "Q6FF", pfx: "DL", otherPfx: "VE", n: 1, others: 1, dbMed: 12 },
    ]);
  });

  it("refuses a file not named for its day, writing nothing", () => {
    const file = join(dir, "spots.zip");
    writeFileSync(file, zip("spots.csv", lines.join("\n")));
    mkdirSync(join(dir, "none"), { recursive: true });
    expect(() => make([file], join(dir, "none"))).toThrow();
  });
});

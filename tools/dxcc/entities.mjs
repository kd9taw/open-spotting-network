// Writes src/dxcc-entities.json, the entity names GET /v0/dxcc/next gives, from the ADIF
// specification's DXCC_Entity_Code enumeration, as factual data: code, name and deleted flag,
// copied as they stand (the names are ADIF's, in its capitals). Code 0 ("None") is left out:
// no entity is listed under it.
//   node tools/dxcc/entities.mjs <enumerations_dxcc_entity_code.csv> <out.json>
// Source: the ADIF 3.1.8 export, https://adif.org.uk/318/resources (linked from
// https://adif.org/318/ADIF_318_resources.htm), read 2026-12-15. Only rows whose ADIF Status
// is "Released" are taken, as the resources page asks.
import { readFileSync, writeFileSync } from "node:fs";

const [csv, out] = process.argv.slice(2);
if (!csv || !out) {
  console.error("usage: node tools/dxcc/entities.mjs <enumerations_dxcc_entity_code.csv> <out.json>");
  process.exit(2);
}
/** One CSV line of quoted fields, as the ADIF export writes them. */
const fields = (line) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replaceAll('""', '"'));
const lines = readFileSync(csv, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
const head = fields(lines[0]);
const col = (name) => {
  const i = head.indexOf(name);
  if (i < 0) throw new Error(`no column ${name}`);
  return i;
};
const [code, name, deleted, version, status] = ["Entity Code", "Entity Name", "Deleted", "ADIF Version", "ADIF Status"].map(col);
const entities = [];
const versions = new Set();
for (const line of lines.slice(1)) {
  const f = fields(line);
  if (f[status] !== "Released") continue;
  versions.add(f[version]);
  const id = Number(f[code]);
  if (!Number.isInteger(id) || id < 1 || id > 1023) continue;
  entities.push([id, f[name], f[deleted] === "Deleted"]);
}
entities.sort((a, b) => a[0] - b[0]);
if (versions.size !== 1) throw new Error(`more than one ADIF version: ${[...versions]}`);
writeFileSync(
  out,
  JSON.stringify({
    source: "ADIF Specification 3.1.8, DXCC_Entity_Code enumeration (Released), https://adif.org.uk/318/resources",
    version: [...versions][0],
    read: "2026-12-15",
    fields: ["id", "name", "deleted"],
    entities,
  }, null, 0).replace(/\],\[/g, "],\n[") + "\n",
);
console.log("entities", entities.length, "deleted", entities.filter((e) => e[2]).length);

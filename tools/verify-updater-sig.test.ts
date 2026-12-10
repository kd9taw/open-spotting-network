// The check the Companion release workflow makes on each updater signature before latest.json
// is written: the signature must verify, against the public key the program carries, over the
// very file published beside it.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { verifySig } from "./verify-updater-sig.mjs";

// A throwaway key made for this test only (`cargo tauri signer generate`, 2026-12-09), and its
// signature of FILE (`cargo tauri signer sign`), exactly as the release build writes them.
const PUBKEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDVCNDM5RTZGQUY4REE0MEYKUldRUHBJMnZiNTVEV3dBOVhUaG52a1JFb2ZXKzVTYTN1Rno5bWMxWmFGR2lQQVdZRXREajlvUVQK";
const FILE = Buffer.from("OSN updater signature fixture\n");
const SIG = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRUHBJMnZiNTVEV3dwbU0xYVpjeFNmcDJES1BWbFp0S3VuSDdwbERCNDRUcDMrWkZKeDlPSkRrWkZyNU1TTDBUQStKSXJURE1tRnJPL0JWazFEWnFBWE12ZjJxYm5zUmdBPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2ODc4MDEyCWZpbGU6aW5zdGFsbGVyLmJpbgpiL0l6LzRQZWptOHVRNmMxYTl5RVBaQzNacVR4OVRVRmpSUHB5WnlwdVFOZWQvL2U0UmtwT2dOMjlWNDZ2bEpWdnkyZFBsQjFiYktwMlRMTGtDcGtBZz09Cg==";
// The project's own fixture key from companion-latest-json.test.ts: a real key, but not SIG's.
const OTHER_PUBKEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDI2REY2RDBDNzlERDNENjcKUldSblBkMTVERzNmSm1OdEVRcFNDZXA1NFI4Z05oZ0ZVSkdHLzZKRytWRjB3RDgrT3RWZ2JybUYK";

/** SIG with one line of its decoded text changed by `edit`, encoded again. */
function editSig(edit: (lines: string[]) => void): string {
  const lines = Buffer.from(SIG, "base64").toString("utf8").split("\n");
  edit(lines);
  return Buffer.from(lines.join("\n")).toString("base64");
}

describe("an updater signature", () => {
  it("verifies over the file it was made for, by the key that made it", () => {
    expect(() => verifySig(PUBKEY, FILE, SIG)).not.toThrow();
    expect(() => verifySig(PUBKEY, FILE, `${SIG}\n`)).not.toThrow();
  });

  it("fails over a file changed by one byte", () => {
    const tampered = Buffer.from(FILE);
    tampered[0] ^= 1;
    expect(() => verifySig(PUBKEY, tampered, SIG)).toThrow(/does not verify/);
  });

  it("fails with a changed trusted comment", () => {
    const sig = editSig((l) => (l[2] = l[2].replace("installer.bin", "evil.bin")));
    expect(() => verifySig(PUBKEY, FILE, sig)).toThrow(/trusted comment/);
  });

  it("fails with a changed signature byte", () => {
    const sig = editSig((l) => {
      const raw = Buffer.from(l[1], "base64");
      raw[20] ^= 1;
      l[1] = raw.toString("base64");
    });
    expect(() => verifySig(PUBKEY, FILE, sig)).toThrow(/does not verify/);
  });

  it("fails against another key", () => {
    expect(() => verifySig(OTHER_PUBKEY, FILE, SIG)).toThrow(/key/);
  });

  it("fails on something that is not a signature", () => {
    expect(() => verifySig(PUBKEY, FILE, "bm90IGEgc2lnbmF0dXJl")).toThrow();
  });
});

describe("the release workflow's check", () => {
  const script = new URL("./verify-updater-sig.mjs", import.meta.url).pathname;
  const run = (files: Record<string, string | Buffer>, pubkey = PUBKEY) => {
    const dir = mkdtempSync(join(tmpdir(), "osn-sig-"));
    const conf = join(dir, "tauri.conf.json");
    writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey } } }));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const sigs = Object.keys(files).filter((n) => n.endsWith(".sig")).map((n) => join(dir, n));
    return spawnSync(process.execPath, [script, conf, ...sigs], { encoding: "utf8" });
  };

  it("passes when every signature verifies against the key in tauri.conf.json", () => {
    const r = run({ "a.exe": FILE, "a.exe.sig": SIG, "b.AppImage": FILE, "b.AppImage.sig": SIG });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("fails when one file of several was changed after signing", () => {
    const tampered = Buffer.concat([FILE, Buffer.from("x")]);
    const r = run({ "a.exe": FILE, "a.exe.sig": SIG, "b.AppImage": tampered, "b.AppImage.sig": SIG });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/b\.AppImage/);
  });

  it("fails when tauri.conf.json carries another key", () => {
    expect(run({ "a.exe": FILE, "a.exe.sig": SIG }, OTHER_PUBKEY).status).toBe(1);
  });

  it("fails when a signed file is missing, and when it is given no signature at all", () => {
    expect(run({ "a.exe.sig": SIG }).status).not.toBe(0);
    expect(run({}).status).not.toBe(0);
  });
});

// Checks that each updater signature verifies, against the public key in tauri.conf.json, over
// the file it sits beside, as every installed Companion will check it before installing. Run
// by .github/workflows/companion-release.yml after the installers are signed and before
// latest.json is written: a signature that does not verify would be refused by every installed
// copy, which would then never update. Uses the public key only.
//
//   node tools/verify-updater-sig.mjs <tauri.conf.json> <file.sig>...
//
// A Tauri signature file is minisign's signature file, base64-encoded: an untrusted comment,
// the signature line ("ED", the key id, and an Ed25519 signature of the file's BLAKE2b-512
// hash), the trusted comment, and the global signature (Ed25519 over the signature and the
// trusted comment's text). Its public key is minisign's, base64-encoded the same way.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The second line of a base64-encoded minisign file, decoded, and the file's lines. */
function decode(b64, what) {
  const lines = Buffer.from(b64.trim(), "base64").toString("utf8").split("\n");
  const raw = Buffer.from(lines[1] ?? "", "base64");
  if (!lines[0]?.startsWith("untrusted comment:")) throw new Error(`not a minisign ${what}`);
  return { lines, raw };
}

/** Throws unless `sigB64` is a valid signature of `bytes` by the key `pubkeyB64`. */
export function verifySig(pubkeyB64, bytes, sigB64) {
  const key = decode(pubkeyB64, "public key").raw;
  if (key.length !== 42 || key.subarray(0, 2).toString() !== "Ed") throw new Error("not a minisign public key");
  const { lines, raw: sig } = decode(sigB64, "signature");
  if (sig.length !== 74) throw new Error("not a minisign signature");
  if (!key.subarray(2, 10).equals(sig.subarray(2, 10))) throw new Error("the signature is by another key than the program's");
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url") }, format: "jwk" });

  const alg = sig.subarray(0, 2).toString();
  // "ED" signs the file's hash, "Ed" (legacy) the file itself.
  const signed = alg === "ED" ? createHash("blake2b512").update(bytes).digest() : alg === "Ed" ? bytes : null;
  if (!signed) throw new Error(`unknown signature algorithm ${JSON.stringify(alg)}`);
  if (!verify(null, signed, pub, sig.subarray(10))) throw new Error("the signature does not verify over this file");

  const prefix = "trusted comment: ";
  const trusted = lines[2] ?? "";
  if (!trusted.startsWith(prefix)) throw new Error("the signature has no trusted comment");
  const global = Buffer.from(lines[3] ?? "", "base64");
  const covered = Buffer.concat([sig.subarray(10), Buffer.from(trusted.slice(prefix.length))]);
  if (global.length !== 64 || !verify(null, covered, pub, global)) throw new Error("the trusted comment's signature does not verify");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [confPath, ...sigs] = process.argv.slice(2);
  if (!confPath || sigs.length === 0) {
    console.error("usage: node tools/verify-updater-sig.mjs <tauri.conf.json> <file.sig>...");
    process.exit(2);
  }
  const pubkey = JSON.parse(readFileSync(confPath, "utf8")).plugins?.updater?.pubkey;
  let failed = false;
  for (const sigPath of sigs) {
    const file = sigPath.replace(/\.sig$/, "");
    try {
      if (file === sigPath) throw new Error("not a .sig file");
      verifySig(pubkey ?? "", readFileSync(file), readFileSync(sigPath, "utf8"));
      console.log(`${file}: verifies`);
    } catch (e) {
      console.error(`${file}: ${e instanceof Error ? e.message : e}`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

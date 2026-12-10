// Writes latest.json, the update manifest the OSN Companion asks for (its updater endpoint in
// companion/src-tauri/tauri.conf.json), from the release's two signed installers. Run by
// .github/workflows/companion-release.yml after the installers are signed; exits non-zero,
// writing nothing, if a signature is missing or is by another key than the one in
// tauri.conf.json (every installed program would reject it), or if that key is the
// throwaway test key.
//
//   node tools/companion-latest-json.mjs <version> <dist folder> <tauri.conf.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const RELEASES = "https://github.com/kd9taw/open-spotting-network/releases";

/** The throwaway key the updater was built and tested with (2026-12-08). Never released. */
export const TEST_KEY_ID = "E3692A9285B79FB3";

/**
 * The key id of a minisign public key or signature, as Tauri stores them (the whole file in
 * base64), in minisign's own spelling. Bytes 2 to 9 of the second line are the id.
 */
export function keyId(b64) {
  const line = Buffer.from(b64.trim(), "base64").toString("utf8").split("\n")[1] ?? "";
  const raw = Buffer.from(line, "base64");
  if (raw.length < 42) throw new Error("not a minisign key or signature");
  return Buffer.from(raw.subarray(2, 10)).reverse().toString("hex").toUpperCase();
}

/**
 * The manifest. Windows gets the NSIS installer. Linux gets the AppImage under
 * `linux-x86_64-appimage` only: the updater looks for `<os>-<arch>-<bundle>` first and then
 * `<os>-<arch>`, so a plain `linux-x86_64` entry would hand a .deb install an AppImage, which
 * it cannot install. A .deb install finds nothing and is offered nothing.
 */
export function latestJson({ version, pubkey, sigs, pubDate }) {
  // A pre-release (0.4.0-beta1) is for those who fetch it by hand: written here, it would be
  // offered to every installed copy. The program refuses one too (companion/src-tauri/src/update.rs).
  const m = /^\d+\.\d+\.\d+(-.+)?$/.exec(version);
  if (!m) throw new Error(`'${version}' is not a version like 0.2.0`);
  if (m[1]) throw new Error(`${version} is a pre-release: no latest.json, so no installed copy is offered it`);
  const want = keyId(pubkey);
  if (want === TEST_KEY_ID) {
    throw new Error("tauri.conf.json carries the throwaway test key: put the release key's public half there first");
  }
  for (const [name, sig] of Object.entries(sigs)) {
    const got = keyId(sig);
    if (got !== want) throw new Error(`the ${name} signature is by key ${got}, not the program's ${want}`);
  }
  const asset = (suffix) => `${RELEASES}/download/companion-v${version}/OSN-Companion-${version}-${suffix}`;
  return {
    version,
    notes: `${RELEASES}/tag/companion-v${version}`,
    pub_date: pubDate.toISOString(),
    platforms: {
      "windows-x86_64": { url: asset("windows-x64-setup.exe"), signature: sigs.windows.trim() },
      "linux-x86_64-appimage": { url: asset("linux-x86_64.AppImage"), signature: sigs.linux.trim() },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, dist, confPath] = process.argv.slice(2);
  if (!version || !dist || !confPath) {
    console.error("usage: node tools/companion-latest-json.mjs <version> <dist folder> <tauri.conf.json>");
    process.exit(2);
  }
  const conf = JSON.parse(readFileSync(confPath, "utf8"));
  const endpoint = `${RELEASES}/latest/download/latest.json`;
  if (JSON.stringify(conf.plugins?.updater?.endpoints) !== JSON.stringify([endpoint])) {
    console.error(`tauri.conf.json does not ask ${endpoint} for updates`);
    process.exit(1);
  }
  const sig = (suffix) => readFileSync(join(dist, `OSN-Companion-${version}-${suffix}.sig`), "utf8");
  try {
    const json = latestJson({
      version,
      pubkey: conf.plugins.updater.pubkey,
      sigs: { windows: sig("windows-x64-setup.exe"), linux: sig("linux-x86_64.AppImage") },
      pubDate: new Date(),
    });
    writeFileSync(join(dist, "latest.json"), `${JSON.stringify(json, null, 2)}\n`);
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}

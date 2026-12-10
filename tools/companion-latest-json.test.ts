// The update manifest the Companion release workflow publishes beside the installers.
// It lives with the tools because it loads a plain Node script.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RELEASES, TEST_KEY_ID, keyId, latestJson } from "./companion-latest-json.mjs";

// A throwaway key made for this test only, and its signature of a small file.
const FIXTURE_PUBKEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDI2REY2RDBDNzlERDNENjcKUldSblBkMTVERzNmSm1OdEVRcFNDZXA1NFI4Z05oZ0ZVSkdHLzZKRytWRjB3RDgrT3RWZ2JybUYK";
const FIXTURE_SIG = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSblBkMTVERzNmSnNQblB4SUJWK2tLSFhtelU5alJrWFd1Tm14TzV3QTdIUFhIWDVydjE0NjYvclFnS2YreUh5Q2UrZWNpUU8wRzYzNmQwaGVPa0ZTdldXOE9vVkhsQXdnPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2NzU2ODQ0CWZpbGU6cGF5bG9hZC5iaW4KNGJEL0Y4SzNPMC9aaDJ6VWEwaDM4NTkzMFFUemNWN3doTE5PY2NmNXV0TDlwOU9xamoraUE5TXB0MlZNMWdRQzhISkI2N1ZsZGJwZmJ3ZDNuUVNtQnc9PQo=";

const conf = JSON.parse(readFileSync(new URL("../companion/src-tauri/tauri.conf.json", import.meta.url), "utf8"));

describe("the Companion's latest.json", () => {
  it("reads a key id from a public key and from a signature alike", () => {
    expect(keyId(FIXTURE_PUBKEY)).toBe("26DF6D0C79DD3D67");
    expect(keyId(FIXTURE_SIG)).toBe("26DF6D0C79DD3D67");
    expect(() => keyId("bm90IGEga2V5")).toThrow();
  });

  it("lists the NSIS installer for Windows and the AppImage for AppImage installs only", () => {
    const json = latestJson({
      version: "0.2.8",
      pubkey: FIXTURE_PUBKEY,
      sigs: { windows: FIXTURE_SIG + "\n", linux: FIXTURE_SIG },
      pubDate: new Date("2026-12-08T12:00:00Z"),
    });
    expect(json).toEqual({
      version: "0.2.8",
      notes: `${RELEASES}/tag/companion-v0.2.8`,
      pub_date: "2026-12-08T12:00:00.000Z",
      platforms: {
        "windows-x86_64": { url: `${RELEASES}/download/companion-v0.2.8/OSN-Companion-0.2.8-windows-x64-setup.exe`, signature: FIXTURE_SIG },
        // Not plain linux-x86_64: a .deb install would fall back to it and be handed an AppImage.
        "linux-x86_64-appimage": { url: `${RELEASES}/download/companion-v0.2.8/OSN-Companion-0.2.8-linux-x86_64.AppImage`, signature: FIXTURE_SIG },
      },
    });
  });

  it("refuses a signature by any key but the one the program carries", () => {
    // A public key with another key id: "Ed", eight id bytes, 32 key bytes.
    const raw = Buffer.concat([Buffer.from("Ed"), Buffer.alloc(8, 7), Buffer.alloc(32)]);
    const other = Buffer.from(`untrusted comment: another key\n${raw.toString("base64")}\n`).toString("base64");
    expect(() => latestJson({ version: "0.2.8", pubkey: other, sigs: { windows: FIXTURE_SIG, linux: FIXTURE_SIG }, pubDate: new Date() })).toThrow(/not the program's/);
  });

  it("refuses to publish for a program that carries the throwaway test key", () => {
    // The key the updater was first built with on 2026-12-08; it was never released.
    const throwaway = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEUzNjkyQTkyODVCNzlGQjMKUldTem43ZUZraXBwNHh2aTg2M3ZFbjJQMjVBSlV0NElqa1FyU2x4SDgvVGhRSVVoWTB1T1ZKM0EK";
    expect(keyId(throwaway)).toBe(TEST_KEY_ID);
    expect(() => latestJson({ version: "0.2.8", pubkey: throwaway, sigs: { windows: FIXTURE_SIG, linux: FIXTURE_SIG }, pubDate: new Date() })).toThrow(/throwaway/);
  });

  it("is never written for a pre-release, so no installed copy is offered one", () => {
    for (const version of ["0.4.0-beta1", "0.4.0-rc.1", "1.0.0-0"]) {
      expect(() => latestJson({ version, pubkey: FIXTURE_PUBKEY, sigs: { windows: FIXTURE_SIG, linux: FIXTURE_SIG }, pubDate: new Date() })).toThrow(/pre-release/);
    }
    for (const version of ["0.4", "v0.4.0", "0.4.0+build"]) {
      expect(() => latestJson({ version, pubkey: FIXTURE_PUBKEY, sigs: { windows: FIXTURE_SIG, linux: FIXTURE_SIG }, pubDate: new Date() })).toThrow(/version/);
    }
  });

  it("is checked against the release key the program carries", () => {
    expect(keyId(conf.plugins.updater.pubkey)).toBe("594B153DAFC133F0");
  });

  it("is what the program asks for", () => {
    expect(conf.plugins.updater.endpoints).toEqual([`${RELEASES}/latest/download/latest.json`]);
  });
});

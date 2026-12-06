import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

// wrangler.jsonc is published with the code. The bridge connects to the feed only when
// CLIENT_CONTACT is set (src/feed-bridge.ts), so the published file must not carry one:
// a copy of this code started as it stands must not connect to PSK Reporter, least of
// all under this project's name. The live server gets its contact as a secret.
test("the published configuration carries no client contact, so a copy cannot connect to the feed", () => {
  const text = readFileSync("wrangler.jsonc", "utf8") // vitest runs from the repository root;
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as { vars: Record<string, string> };
  expect(config.vars).not.toHaveProperty("CLIENT_CONTACT");
  expect(text).not.toMatch(/KD9TAW/);
});

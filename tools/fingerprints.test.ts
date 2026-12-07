// The check the hourly fingerprints workflow runs before it commits (decision 118): the
// public copy only ever grows, and only by hours that link to the ones before.
// It lives with the tools because it loads a plain Node script.
import { describe, expect, it } from "vitest";
import { GENESIS, commitment, digest, hourName, link as serverLink, part } from "../src/fingerprints";
import { appendable, checkFresh, link } from "./fingerprints.mjs";

type Hour = { hour: string; commitment: string; hash: string };

const H0 = 1_800_000_000_000;
async function hours(n: number, from = 0, prev = GENESIS): Promise<Hour[]> {
  return chainOf(Array.from({ length: n }, (_, i) => from + i), prev);
}
/** A chain that links properly over the given hours, whatever they are. */
async function chainOf(at: number[], prev = GENESIS): Promise<Hour[]> {
  const out: Hour[] = [];
  for (const i of at) {
    const hour = hourName(H0 + i * 3_600_000);
    const empty = await part(String(i).padStart(64, "0"), await digest([]));
    const c = await commitment(hour, empty, empty);
    prev = await serverLink(prev, hour, c);
    out.push({ hour, commitment: c, hash: prev });
  }
  return out;
}

describe("the fingerprints workflow's check", () => {
  it("links hours exactly as the server does", async () => {
    const [h] = await hours(1);
    expect(await link(GENESIS, h!.hour, h!.commitment)).toBe(h!.hash);
  });

  it("takes a first page from the genesis, and new hours that link to the last kept one", async () => {
    const all = await hours(5);
    expect(await appendable([], all.slice(0, 3))).toEqual(all.slice(0, 3));
    expect(await appendable(all.slice(0, 3), all.slice(3))).toEqual(all.slice(3));
    expect(await appendable(all, [])).toEqual([]);
  });

  it("rejects a broken link", async () => {
    const all = await hours(4);
    const broken = { ...all[3]!, hash: all[3]!.hash.replace(/^./, (c) => (c === "0" ? "1" : "0")) };
    await expect(appendable(all.slice(0, 3), [broken])).rejects.toThrow(/does not link/);
    const swapped = { ...all[3]!, commitment: all[2]!.commitment };
    await expect(appendable(all.slice(0, 3), [swapped])).rejects.toThrow(/does not link/);
  });

  it("rejects a chain that the server started again", async () => {
    const all = await hours(3);
    const restarted = await hours(1, 3); // hour 3, linked from the genesis instead of hour 2
    await expect(appendable(all, restarted)).rejects.toThrow(/does not link/);
  });

  it("rejects a missing or repeated hour, even where every hash links", async () => {
    const gap = await chainOf([0, 1, 3]);
    await expect(appendable(gap.slice(0, 2), gap.slice(2))).rejects.toThrow(/does not follow/);
    const again = await chainOf([0, 1, 1]);
    await expect(appendable(again.slice(0, 2), again.slice(2))).rejects.toThrow(/does not follow/);
  });

  it("rejects a kept copy that was changed", async () => {
    const all = await hours(4);
    const edited = [all[0]!, { ...all[1]!, commitment: all[0]!.commitment }, all[2]!];
    await expect(appendable(edited, all.slice(3))).rejects.toThrow(/does not link/);
  });

  it("rejects a malformed entry", async () => {
    const all = await hours(1);
    await expect(appendable([], [{ ...all[0]!, hash: "XYZ" }])).rejects.toThrow(/malformed/);
    await expect(appendable([], [{ ...all[0]!, extra: 1 }])).rejects.toThrow(/malformed/);
  });

  it("fails when the server's chain has not advanced for three hours", async () => {
    const all = await hours(3); // the newest hour starts at H0 + 2 h
    const newest = H0 + 2 * 3_600_000;
    // Hour H is hashed at the start of H + 2, so the newest is normally about two hours old.
    expect(() => checkFresh(all, newest + 2 * 3_600_000 + 17 * 60_000)).not.toThrow();
    expect(() => checkFresh(all, newest + 5 * 3_600_000)).not.toThrow();
    expect(() => checkFresh(all, newest + 5 * 3_600_000 + 1)).toThrow(/not advanced/);
    expect(() => checkFresh([], newest)).toThrow(/no hours/);
  });
});

// One PSKReporter spot, with the feed's short field names spelled out. Nothing is derived.

export interface Spot {
  sq: number;
  freqHz: number;
  band: string;
  mode: string;
  snrDb: number;
  /** When the receiver says it heard the signal, Unix seconds. */
  rxTime: number;
  /** Start of the transmission, when the feed could work it out. */
  txTime?: number;
  senderCall: string;
  senderGrid: string;
  senderDxcc: number;
  receiverCall: string;
  receiverGrid: string;
  receiverDxcc: number;
}

const text = new TextDecoder();

export function parseSpot(payload: Uint8Array): Spot | undefined {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text.decode(payload));
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null) return undefined;
  if (typeof o.sq !== "number" || typeof o.t !== "number") return undefined;
  if (typeof o.sc !== "string" || typeof o.rc !== "string") return undefined;
  const spot: Spot = {
    sq: o.sq,
    freqHz: o.f as number,
    band: o.b as string,
    mode: o.md as string,
    snrDb: o.rp as number,
    rxTime: o.t,
    senderCall: o.sc,
    // The feed's locators run to a few metres. Six characters is as fine as is kept.
    senderGrid: coarse(o.sl),
    senderDxcc: o.sa as number,
    receiverCall: o.rc,
    receiverGrid: coarse(o.rl),
    receiverDxcc: o.ra as number,
  };
  if (typeof o.t_tx === "number") spot.txTime = o.t_tx;
  return spot;
}

const coarse = (locator: unknown) => (typeof locator === "string" ? locator.slice(0, 6) : (locator as string));

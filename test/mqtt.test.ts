import { describe, expect, it } from "vitest";
import { Decoder, connectPacket, pingreqPacket, subscribePacket, type Packet } from "../src/mqtt";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join(" ");
const bytes = (...parts: (number | string)[]) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "number" ? [p] : [...new TextEncoder().encode(p)])));

function publish(topic: string, payload: string, flags = 0): Uint8Array {
  const body = bytes(topic.length >> 8, topic.length & 0xff, topic, ...(flags & 0x06 ? [0, 7] : []), payload);
  const len: number[] = [];
  let n = body.length;
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 0x80;
    len.push(d);
  } while (n > 0);
  return Uint8Array.from([0x30 | flags, ...len, ...body]);
}

function decodeAll(chunks: Uint8Array[]): Packet[] {
  const d = new Decoder();
  return chunks.flatMap((c) => d.push(c));
}

describe("encoding", () => {
  it("builds an MQTT 3.1.1 CONNECT with a clean session and no credentials", () => {
    expect(hex(connectPacket("ab", 60))).toBe("10 0e 00 04 4d 51 54 54 04 02 00 3c 00 02 61 62");
  });

  it("builds a SUBSCRIBE for one topic at QoS 0", () => {
    expect(hex(subscribePacket(1, ["a/#"]))).toBe("82 08 00 01 00 03 61 2f 23 00");
  });

  it("builds one SUBSCRIBE for several topics", () => {
    expect(hex(subscribePacket(1, ["a/#", "b"]))).toBe("82 0c 00 01 00 03 61 2f 23 00 00 01 62 00");
  });

  it("builds a PINGREQ", () => {
    expect(hex(pingreqPacket())).toBe("c0 00");
  });
});

describe("decoding", () => {
  it("reads CONNACK, SUBACK and PINGRESP", () => {
    expect(decodeAll([bytes(0x20, 2, 0, 0, 0x90, 3, 0, 1, 0, 0xd0, 0)])).toEqual([
      { type: "connack", returnCode: 0 },
      { type: "suback", packetId: 1, granted: [0] },
      { type: "pingresp" },
    ]);
  });

  it("reports a refused connection and a refused subscription", () => {
    expect(decodeAll([bytes(0x20, 2, 0, 2, 0x90, 3, 0, 1, 0x80)])).toEqual([
      { type: "connack", returnCode: 2 },
      { type: "suback", packetId: 1, granted: [0x80] },
    ]);
  });

  it("reads a PUBLISH", () => {
    const [p] = decodeAll([publish("pskr/filter/v2/20m/FT8/A/B", '{"sq":1}')]);
    expect(p).toMatchObject({ type: "publish", topic: "pskr/filter/v2/20m/FT8/A/B" });
    expect(new TextDecoder().decode((p as { payload: Uint8Array }).payload)).toBe('{"sq":1}');
  });

  it("skips the packet id of a QoS 1 PUBLISH", () => {
    const [p] = decodeAll([publish("t", "xyz", 0x02)]);
    expect(new TextDecoder().decode((p as { payload: Uint8Array }).payload)).toBe("xyz");
  });

  it("reads a PUBLISH whose length needs two bytes", () => {
    const payload = "x".repeat(300);
    const [p] = decodeAll([publish("t", payload)]);
    expect((p as { payload: Uint8Array }).payload.length).toBe(300);
  });

  it("reassembles packets split at every possible byte", () => {
    const stream = Uint8Array.from([...publish("t/1", "a".repeat(200)), ...publish("t/2", "bb"), 0xd0, 0]);
    for (let cut = 1; cut < stream.length; cut++) {
      const got = decodeAll([stream.slice(0, cut), stream.slice(cut)]);
      expect(got.map((p) => p.type)).toEqual(["publish", "publish", "pingresp"]);
      expect((got[1] as { topic: string }).topic).toBe("t/2");
    }
  });

  it("keeps a payload intact after later chunks arrive", () => {
    const d = new Decoder();
    const [p] = d.push(publish("t", "first"));
    d.push(publish("t", "second"));
    expect(new TextDecoder().decode((p as { payload: Uint8Array }).payload)).toBe("first");
  });

  it("rejects a remaining length longer than four bytes", () => {
    expect(() => decodeAll([bytes(0x30, 0xff, 0xff, 0xff, 0xff, 0x01)])).toThrow(/length/);
  });

  it("ignores packet types a subscriber has no use for", () => {
    expect(decodeAll([bytes(0xb0, 2, 0, 1, 0xd0, 0)])).toEqual([{ type: "pingresp" }]);
  });
});

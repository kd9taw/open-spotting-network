// The part of MQTT 3.1.1 that a read-only QoS 0 subscriber needs: CONNECT, SUBSCRIBE and
// PINGREQ out; CONNACK, SUBACK, PUBLISH and PINGRESP in.

export type Packet =
  | { type: "connack"; returnCode: number }
  | { type: "suback"; packetId: number; granted: number[] }
  | { type: "publish"; topic: string; payload: Uint8Array }
  | { type: "pingresp" };

const utf8 = new TextEncoder();
const text = new TextDecoder();

function str(s: string): number[] {
  const b = utf8.encode(s);
  return [b.length >> 8, b.length & 0xff, ...b];
}

function packet(header: number, body: number[]): Uint8Array {
  const len: number[] = [];
  let n = body.length;
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    len.push(digit);
  } while (n > 0);
  return Uint8Array.from([header, ...len, ...body]);
}

/** Clean session, no will, no credentials. */
export function connectPacket(clientId: string, keepAliveSeconds: number): Uint8Array {
  return packet(0x10, [...str("MQTT"), 4, 0x02, keepAliveSeconds >> 8, keepAliveSeconds & 0xff, ...str(clientId)]);
}

/** One SUBSCRIBE for every topic, each at QoS 0. */
export function subscribePacket(packetId: number, topics: string[]): Uint8Array {
  return packet(0x82, [packetId >> 8, packetId & 0xff, ...topics.flatMap((t) => [...str(t), 0])]);
}

export function pingreqPacket(): Uint8Array {
  return Uint8Array.from([0xc0, 0]);
}

/** Turns a byte stream, cut anywhere, into packets. */
export class Decoder {
  private rest: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): Packet[] {
    let buf = chunk;
    if (this.rest.length > 0) {
      buf = new Uint8Array(this.rest.length + chunk.length);
      buf.set(this.rest);
      buf.set(chunk, this.rest.length);
    }
    const out: Packet[] = [];
    let pos = 0;
    for (;;) {
      // Fixed header: one type byte, then the remaining length in one to four bytes.
      let len = 0;
      let i = pos + 1;
      let complete = false;
      for (let shift = 0; i < buf.length; shift += 7) {
        if (shift > 21) throw new Error("MQTT remaining length runs past four bytes");
        const digit = buf[i++]!;
        len += (digit & 0x7f) << shift;
        if ((digit & 0x80) === 0) {
          complete = true;
          break;
        }
      }
      if (!complete || i + len > buf.length) break;
      const p = parse(buf[pos]!, buf.subarray(i, i + len));
      if (p) out.push(p);
      pos = i + len;
    }
    // Copy the tail so the next chunk cannot overwrite it.
    this.rest = buf.slice(pos);
    return out;
  }
}

function parse(header: number, body: Uint8Array): Packet | undefined {
  switch (header >> 4) {
    case 2:
      return { type: "connack", returnCode: body[1] ?? 0xff };
    case 3: {
      const topicLen = ((body[0] ?? 0) << 8) | (body[1] ?? 0);
      const qos = (header >> 1) & 3;
      const start = 2 + topicLen + (qos > 0 ? 2 : 0);
      // slice, not subarray: the payload must outlive the buffer it was read from.
      return { type: "publish", topic: text.decode(body.subarray(2, 2 + topicLen)), payload: body.slice(start) };
    }
    case 9:
      return { type: "suback", packetId: ((body[0] ?? 0) << 8) | (body[1] ?? 0), granted: [...body.subarray(2)] };
    case 13:
      return { type: "pingresp" };
    default:
      return undefined;
  }
}

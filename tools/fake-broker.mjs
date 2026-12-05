// A stand-in for the feed, for local runs that must not touch the real one.
// Accepts any CONNECT and SUBSCRIBE, answers pings, and publishes made-up spots.
//   node tools/fake-broker.mjs [port] [spots per second]
// Then run wrangler dev with FEED_HOST=127.0.0.1 FEED_PORT=<port> FEED_TLS=off in .dev.vars.
import { createServer } from "node:net";

const port = Number(process.argv[2] ?? 18830);
const perSecond = Number(process.argv[3] ?? 5);
const calls = ["K1ABC", "W9XYZ", "JA1ZZZ", "DL1XYZ", "VK2DEF", "PY2GHI"];
let sq = 1;

function publish(topic, payload) {
  const t = Buffer.from(topic), p = Buffer.from(payload);
  let n = 2 + t.length + p.length;
  const len = [];
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 0x80; len.push(d); } while (n > 0);
  return Buffer.concat([Buffer.from([0x30, ...len, t.length >> 8, t.length & 0xff]), t, p]);
}

createServer((socket) => {
  console.log("client connected");
  let timer;
  socket.on("data", (data) => {
    const type = data[0] >> 4;
    if (type === 1) socket.write(Buffer.from([0x20, 2, 0, 0]));
    if (type === 8) {
      socket.write(Buffer.from([0x90, 3, data[2], data[3], 0]));
      timer = setInterval(() => {
        const [sc, rc] = [calls[sq % calls.length], calls[(sq * 5 + 1) % calls.length]];
        const spot = { sq: sq++, f: 14074000 + (sq % 3000), md: "FT8", rp: -(sq % 24), t: Math.floor(Date.now() / 1000) - (sq % 90),
          sc, sl: "FN42", rc, rl: "PM95", sa: 291, ra: 339, b: "20m" };
        socket.write(publish(`pskr/filter/v2/20m/FT8/${sc}/${rc}/FN42/PM95/291/339`, JSON.stringify(spot)));
      }, 1000 / perSecond);
    }
    if (type === 12) socket.write(Buffer.from([0xd0, 0]));
  });
  socket.on("close", () => { clearInterval(timer); console.log("client gone"); });
  socket.on("error", () => {});
}).listen(port, "127.0.0.1", () => console.log(`fake broker on 127.0.0.1:${port}, ${perSecond} spots/s`));

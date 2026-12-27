// A small client for the bucket's S3-compatible API (Cloudflare R2), for the report card's
// daily run (tools/cards-daily.mjs). AWS Signature Version 4 with Node's own crypto and
// fetch: no added dependency. Path-style requests, region "auto" as R2 asks.
//
// Nothing here prints anything. An error names the method, the key and the HTTP status:
// never a credential, and keys hold no callsign.
import { createHash, createHmac } from "node:crypto";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as Signature Version 4 asks. */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The Authorization header for one request (Signature Version 4). `headers` are the headers
 * to sign, lower-case names; `path` is already encoded; `query` is a plain object.
 */
export function authorization({ method, path, query = {}, headers, payloadHash, accessKeyId, secretAccessKey, region, service, amzDate }) {
  const day = amzDate.slice(0, 8);
  const names = Object.keys(headers).sort();
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join("&");
  const canonical = [method, path, canonicalQuery, ...names.map((n) => `${n}:${String(headers[n]).trim()}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), "aws4_request");
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
}

const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const all = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => unxml(m[1]));

/**
 * The bucket as get, put, list and del. `get` gives a Buffer or null when the key is absent;
 * `list` gives every key under a prefix, and with a delimiter the common prefixes too.
 */
export function r2Store({ endpoint, bucket, accessKeyId, secretAccessKey, region = "auto" }) {
  const base = new URL(endpoint);
  async function send(method, key, { query = {}, body, extra = {} } = {}) {
    const path = `/${enc(bucket)}${key === "" ? "/" : `/${key.split("/").map(enc).join("/")}`}`;
    const payloadHash = sha256(body ?? "");
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const headers = { ...extra, host: base.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    const auth = authorization({ method, path, query, headers, payloadHash, accessKeyId, secretAccessKey, region, service: "s3", amzDate });
    const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join("&");
    const url = `${base.origin}${path}${qs ? `?${qs}` : ""}`;
    const { host, ...sent } = headers;
    return fetch(url, { method, headers: { ...sent, authorization: auth }, body });
  }
  // `said`: a message written here, which tools/cards-daily.mjs may print.
  // `status` and `code`, the store's own name for the error, are for a caller to go by.
  const fail = async (method, key, r) =>
    Object.assign(new Error(`bucket ${method} ${key}: HTTP ${r.status}`), { said: true, status: r.status, code: all(await r.text(), "Code")[0] });
  return {
    async get(key) {
      const r = await send("GET", key);
      if (r.status === 404) return null;
      if (!r.ok) throw await fail("GET", key, r);
      return Buffer.from(await r.arrayBuffer());
    },
    /** `headers`, lower-case names, are kept with the object and sent with it (content-type, cache-control). */
    async put(key, body, headers) {
      const r = await send("PUT", key, { body, extra: headers });
      if (!r.ok) throw await fail("PUT", key, r);
      await r.arrayBuffer();
    },
    async del(key) {
      const r = await send("DELETE", key);
      if (!r.ok && r.status !== 404) throw await fail("DELETE", key, r);
      await r.arrayBuffer();
    },
    async list(prefix, delimiter) {
      const keys = [], prefixes = [];
      let token;
      do {
        const query = { "list-type": "2", prefix, ...(delimiter && { delimiter }), ...(token && { "continuation-token": token }) };
        const r = await send("GET", "", { query });
        if (!r.ok) throw await fail("LIST", prefix, r);
        const xml = await r.text();
        keys.push(...all(xml, "Key"));
        prefixes.push(...[...xml.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>/g)].map((m) => unxml(m[1])));
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? all(xml, "NextContinuationToken")[0] : undefined;
      } while (token);
      return { keys, prefixes };
    },
  };
}

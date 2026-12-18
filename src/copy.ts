// The owner's second copy of what exists nowhere else (decision 203): the decode files and the
// forecasts kept as issued, pulled to the owner's machine by tools/fetch-capture.mjs. Two routes,
// under /capture, so the router asks for the token before either (src/index.ts); no CORS.
//
//   GET /capture/objects?prefix=<one of COPY_PREFIXES>[&after=<key>]
//       {objects: [{key, size, version}], more}, by key, at most 1,000 after `after`. Live decode
//       files and kept forecasts are listed from the bucket (version: its etag). History parts are
//       listed from the Heard object's own record of the parts it holds and has not set aside
//       (version: the SHA-256 of the part's text), so a removal on request (decision 75) or a
//       replaced split reaches the copy, and a bucket accident does not.
//   GET /capture/object?key=<key>
//       The stored bytes, as stored. Only under COPY_PREFIXES, and a history part only while held.

export const COPY_PREFIXES = ["heard/v1/live/", "heard/v1/history/", "issued/v1/"] as const;
const HISTORY = "heard/v1/history/";
const PAGE = 1000;

export async function copyRoute(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (url.pathname === "/capture/objects") {
    const prefix = url.searchParams.get("prefix") ?? "";
    if (!(COPY_PREFIXES as readonly string[]).includes(prefix)) return new Response(`prefix: one of ${COPY_PREFIXES.join(", ")}`, { status: 400 });
    const after = url.searchParams.get("after") ?? "";
    if (prefix === HISTORY) {
      const rows = await env.HEARD.getByName("history").historyHeld(after, PAGE);
      return Response.json({ objects: rows, more: rows.length === PAGE });
    }
    const page = await env.ARCHIVE.list({ prefix, limit: PAGE, ...(after ? { startAfter: after } : {}) });
    return Response.json({ objects: page.objects.map((o) => ({ key: o.key, size: o.size, version: o.etag })), more: page.truncated });
  }
  const key = url.searchParams.get("key") ?? "";
  if (!COPY_PREFIXES.some((p) => key.startsWith(p))) return new Response(`key: under one of ${COPY_PREFIXES.join(", ")}`, { status: 400 });
  if (key.startsWith(HISTORY) && !(await env.HEARD.getByName("history").historyPartHeld(key))) return new Response("Not found", { status: 404 });
  const o = await env.ARCHIVE.get(key);
  if (!o) return new Response("Not found", { status: 404 });
  return new Response(o.body, { headers: { "content-type": "application/octet-stream" } });
}

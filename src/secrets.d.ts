// The secrets this Worker is given. `wrangler types` learns them only from a local
// `.dev.vars`, which CI and a fresh clone do not have, so they are declared here too.
interface Env {
  QUERY_TOKEN: string;
  // The contact named in the feed's client ID. Absent in a copy of this code, and then
  // the bridge does not connect (see wrangler.jsonc).
  CLIENT_CONTACT?: string;
  // The heard off switch (src/heard-object.ts): on only when exactly "on". A secret, so no
  // deploy changes it.
  HEARD_ON?: string;
  // Starts this repository's scheduled workflows (src/jobs.ts): a fine-grained GitHub token for
  // this repository only, with "Actions: read and write". Absent, none is started.
  GITHUB_DISPATCH_TOKEN?: string;
}

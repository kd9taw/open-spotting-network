// Starts this repository's scheduled workflows on time: GitHub runs their own schedules hours
// late or not at all. Those schedules stay as the backup, and a second start is harmless: each
// workflow runs one at a time, and a run that finds its work done does nothing.
// https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event
const WORKFLOWS = "https://api.github.com/repos/kd9taw/open-spotting-network/actions/workflows";

/**
 * The workflows due at a tick of the 15-minute cron, "HH:MM" in UTC. The two daily jobs need the
 * day's capture closed and stored (00:15Z), and the summaries come after the cards so that the two
 * do not read the same capture at once. Each has a second start 45 minutes later, which makes up
 * a first one that GitHub refused or that failed, with nothing to remember between ticks. The
 * fingerprints run every hour and catch up by themselves.
 */
function due(time: string): string[] {
  const jobs = [];
  if (time === "00:30" || time === "01:15") jobs.push("cards.yml");
  if (time === "01:45" || time === "02:30") jobs.push("summaries.yml");
  if (time.endsWith(":45")) jobs.push("fingerprints.yml");
  return jobs;
}

/** Starts what is due at `at` (ms). Never throws, and gives GitHub 10 seconds at most. */
export async function startJobs(at: number, token: string | undefined): Promise<void> {
  const jobs = due(new Date(at).toISOString().slice(11, 16));
  if (!jobs.length) return;
  if (!token) return console.log("jobs: no GITHUB_DISPATCH_TOKEN, nothing started");
  await Promise.all(
    jobs.map(async (job) => {
      // Only the status or the error's name is logged: a message or a reply could quote the token.
      let why: string | number;
      try {
        const res = await fetch(`${WORKFLOWS}/${job}/dispatches`, {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "user-agent": "osn-jobs/1",
            "x-github-api-version": "2026-03-10",
          },
          body: JSON.stringify({ ref: "main" }),
          // The token goes to api.github.com only: a redirect is a refusal, never followed.
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return console.log(`jobs: ${job} started`);
        why = res.status;
      } catch (e) {
        why = e instanceof Error ? e.name : "error";
      }
      console.error(`jobs: ${job} not started: ${why}`);
    }),
  );
}

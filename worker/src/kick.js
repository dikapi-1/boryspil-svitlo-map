// Backup for GitHub's `schedule` events, which are often late or skipped: started by the worker's
// cron trigger (wrangler.toml), it starts a data workflow whose last run is too old.

// Workflow -> start it when its last run began longer ago than `staleMin` minutes.
// `hoursUtc`: only at these UTC hours (the nightly collection runs at night, Kyiv time).
const WATCH = [
  { file: 'live.yml', staleMin: 40 },
  { file: 'collect.yml', staleMin: 20 * 60, hoursUtc: [2, 3, 4, 5] },
];

async function github(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${env.GH_REPO}/${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'svitlo-reports-worker',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  });
}

/** Starts the data workflows that GitHub's own schedule missed. Returns what it did, for logs. */
export async function kickWorkflows(env, now = new Date()) {
  if (!env.GH_TOKEN || !env.GH_REPO) return ['no GH_TOKEN, skipped'];
  const log = [];
  for (const w of WATCH) {
    if (w.hoursUtc && !w.hoursUtc.includes(now.getUTCHours())) continue;
    const r = await github(env, `actions/workflows/${w.file}/runs?per_page=5&branch=main`);
    if (!r.ok) { log.push(`${w.file}: runs HTTP ${r.status}`); continue; }
    // Pull request runs of live.yml check a few streets only; they do not count.
    const runs = ((await r.json()).workflow_runs || []).filter((x) => x.event !== 'pull_request');
    const last = runs[0];
    const busy = runs.some((x) => x.status !== 'completed');
    const age = last ? (now - new Date(last.created_at)) / 60000 : Infinity;
    if (busy || age < w.staleMin) { log.push(`${w.file}: ok (${busy ? 'running' : `${Math.round(age)} min ago`})`); continue; }
    const d = await github(env, `actions/workflows/${w.file}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
    log.push(`${w.file}: last run ${Math.round(age)} min ago, started: HTTP ${d.status}`);
  }
  return log;
}

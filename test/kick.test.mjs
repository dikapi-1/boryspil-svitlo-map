import test from 'node:test';
import assert from 'node:assert/strict';
import { kickWorkflows } from '../worker/src/kick.js';

function fakeGithub(runsByFile) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    const file = url.match(/workflows\/([^/]+)\//)[1];
    if (url.endsWith('/dispatches')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ workflow_runs: runsByFile[file] || [] }), { status: 200 });
  };
  return calls;
}
const env = { GH_TOKEN: 't', GH_REPO: 'o/r' };
const now = new Date('2026-12-14T10:02:00Z');
const run = (minAgo, extra = {}) => ({ created_at: new Date(now - minAgo * 60000).toISOString(), status: 'completed', event: 'schedule', ...extra });

test('starts live.yml when its last run is old, ignores pull request runs', async () => {
  const calls = fakeGithub({ 'live.yml': [run(5, { event: 'pull_request' }), run(120)] });
  const log = await kickWorkflows(env, now);
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('live.yml/dispatches')));
  assert.ok(!calls.some((c) => c.url.includes('collect.yml')), 'collect is only checked at night');
  assert.match(log[0], /started/);
});

test('leaves a recent or running workflow alone; nightly collection only at night', async () => {
  let calls = fakeGithub({ 'live.yml': [run(10)] });
  await kickWorkflows(env, now);
  assert.ok(!calls.some((c) => c.method === 'POST'));
  calls = fakeGithub({ 'live.yml': [run(1, { status: 'in_progress' }), run(90)], 'collect.yml': [run(30 * 60)] });
  await kickWorkflows(env, new Date('2026-12-14T03:02:00Z'));
  const posts = calls.filter((c) => c.method === 'POST').map((c) => c.url);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /collect\.yml/);
});

test('does nothing without a token', async () => {
  const calls = fakeGithub({});
  assert.deepEqual(await kickWorkflows({}, now), ['no GH_TOKEN, skipped']);
  assert.equal(calls.length, 0);
});

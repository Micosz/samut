import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

test('POST /api/runs/:id/resume-on-reset validates state and rejects non-quota-stopped runs', async (t) => {
  const root = tempFolder(t);
  const server = await startServer({ ...testOptions(root), agents: { codex: fakeCodex } });
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());

  const chat = await app.createChat();
  assert.equal((await app.send(chat.id, 'hi', { agent: 'codex' })).status, 202);
  const state = await app.finished(chat.id);
  const runId = state.runs.at(-1).id;

  const bad = await app.request('POST', `runs/${runId}/resume-on-reset`);
  assert.equal(bad.status, 409);
  assert.equal(bad.body.error.code, 'invalid_state');

  const missing = await app.request('POST', 'runs/missing-id/resume-on-reset');
  assert.equal(missing.status, 404);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNewerVersion, parseSemver } from '../src/updates.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

test('parseSemver and isNewerVersion compare versions safely', () => {
  assert.deepEqual(parseSemver('codex-cli 0.165.0'), [0, 165, 0]);
  assert.equal(parseSemver('unknown'), null);
  assert.equal(isNewerVersion('0.166.0', 'codex-cli 0.165.0'), true);
  assert.equal(isNewerVersion('0.165.0', 'codex-cli 0.165.0'), false);
  assert.equal(isNewerVersion('0.164.9', 'codex-cli 0.165.0'), false);
  assert.equal(isNewerVersion('1.0.0', '0.99.9'), true);
  assert.equal(isNewerVersion('bad', '0.165.0'), false);
});

test('GET /api/updates and POST /api/updates/check return cached and refreshed updates without network', async (t) => {
  const root = tempFolder(t);
  let calls = 0;
  const server = await startServer({
    ...testOptions(root),
    agents: { codex: fakeCodex },
    checkUpdates: async () => {
      calls += 1;
      return [{ id: 'codex', name: 'Codex CLI', current: '0.165.0', latest: '0.166.0', command: 'npm install -g @openai/codex' }];
    },
  });
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());

  const initial = await app.request('GET', 'updates');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.checkedAt, null);
  assert.deepEqual(initial.body.updates, []);
  assert.equal(calls, 0);

  const refreshed = await app.request('POST', 'updates/check');
  assert.equal(refreshed.status, 200);
  assert.equal(calls, 1);
  assert.equal(refreshed.body.updates.length, 1);
  assert.equal(refreshed.body.updates[0].id, 'codex');

  const cached = await app.request('GET', 'updates');
  assert.equal(cached.status, 200);
  assert.equal(cached.body.updates.length, 1);
  assert.equal(calls, 1);
});

test('failing update check does not crash the server', async (t) => {
  const root = tempFolder(t);
  const server = await startServer({
    ...testOptions(root),
    agents: { codex: fakeCodex },
    checkUpdates: async () => { throw new Error('offline'); },
  });
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());

  const res = await app.request('POST', 'updates/check');
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.checkedAt, 'number');
  assert.deepEqual(res.body.updates, []);
});

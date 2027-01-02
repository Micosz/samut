import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseScheduleDraft } from '../src/schedule-draft.ts';
import { start } from './helper.ts';

test('parseScheduleDraft handles Thai and English schedule phrasing', () => {
  const th = parseScheduleDraft('ทุกวันจันทร์ 9 โมง สรุปงานค้างให้ codex');
  assert.deepEqual(th.days, [1]);
  assert.equal(th.time, '09:00');
  assert.equal(th.agent, 'codex');

  const wd = parseScheduleDraft('Weekdays 14:30 summarize repo with claude');
  assert.deepEqual(wd.days, [1, 2, 3, 4, 5]);
  assert.equal(wd.time, '14:30');
  assert.equal(wd.agent, 'claude');

  const daily = parseScheduleDraft('ทุกวัน 2 ทุ่ม เช็กสถานะ');
  assert.deepEqual(daily.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(daily.time, '20:00');
});

test('POST /api/schedules/draft returns form draft without creating a schedule', async (t) => {
  const app = await start(t);
  const res = await app.request('POST', 'schedules/draft', { text: 'Every day 8am check tests with gemini' });
  assert.equal(res.status, 200);
  assert.equal(res.body.draft.time, '08:00');
  assert.deepEqual(res.body.draft.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(res.body.draft.agent, 'gemini');
  const list = await app.request('GET', 'schedules');
  assert.equal(list.body.schedules.length, 0);
});

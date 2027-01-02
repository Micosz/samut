import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canSuggestForAgent, cleanSuggestion } from '../src/suggestions.ts';
import type { Agent } from '../src/agent.ts';

function stubAgent(quotaResult: any): Agent {
  return {
    check: async () => ({ version: '1.0.0' }),
    quota: async () => quotaResult,
    models: async () => null,
    parse: () => [],
    command: () => ({ file: 'true', args: [], env: {} }),
  };
}

test('cleanSuggestion trims quotes, collapses whitespace, and caps length at 500', () => {
  assert.equal(cleanSuggestion('  "What   next?"  '), 'What next?');
  assert.equal(cleanSuggestion('   '), null);
  assert.equal(cleanSuggestion(null), null);
  assert.equal(cleanSuggestion('a'.repeat(600))?.length, 500);
});

test('canSuggestForAgent skips exhausted or >=80% quota agents', async () => {
  assert.equal(await canSuggestForAgent(stubAgent(null)), true);
  assert.equal(await canSuggestForAgent(stubAgent({ exhausted: false, windows: [{ minutes: 300, usedPercent: 40, resetsAt: null }] })), true);
  assert.equal(await canSuggestForAgent(stubAgent({ exhausted: false, windows: [{ minutes: 300, usedPercent: 80, resetsAt: null }] })), false);
  assert.equal(await canSuggestForAgent(stubAgent({ exhausted: true, windows: [] })), false);
});

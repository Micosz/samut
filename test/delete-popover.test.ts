import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('deleteChat uses anchored frosted-glass popover instead of native confirm()', () => {
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const styleCss = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

  assert.match(appJs, /function confirmAt\(/);
  assert.match(appJs, /node\.setAttribute\('popover', 'manual'\)/);
  assert.match(appJs, /async function deleteChat\([\s\S]*?confirmAt\(/);
  const deleteFn = appJs.slice(appJs.indexOf('async function deleteChat('), appJs.indexOf('async function deleteChat(') + 900);
  assert.doesNotMatch(deleteFn, /\bconfirm\(/);
  assert.doesNotMatch(appJs.slice(appJs.indexOf('function confirmAt('), appJs.indexOf('async function deleteChat(')), /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.match(styleCss, /\.confirm-pop\s*\{/);
  assert.match(styleCss, /backdrop-filter:\s*blur\(/);
});

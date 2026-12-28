import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminalSegments } from '../src/features/code-sessions/terminal-text.ts';

const text = (value: string) =>
  terminalSegments(value)
    .map(segment => segment.text)
    .join('');

test('text without colours stays one piece, markup included', () => {
  assert.deepEqual(terminalSegments('<b>a</b>\n  & b'), [{ text: '<b>a</b>\n  & b' }]);
  assert.deepEqual(terminalSegments(''), []);
});

test('basic, bright and reset colours', () => {
  assert.deepEqual(terminalSegments('a\x1b[32mb\x1b[91mc\x1b[0md\x1b[1;34me\x1b[me'), [
    { text: 'a' },
    { text: 'b', style: { color: '#50fa7b' } },
    { text: 'c', style: { color: '#ff6e6e' } },
    { text: 'd' },
    { text: 'e', style: { color: '#bd93f9', fontWeight: 600 } },
    { text: 'e' },
  ]);
});

test('one attribute ends without ending the others', () => {
  assert.deepEqual(terminalSegments('\x1b[1;3;4;31ma\x1b[22mb\x1b[23;24mc\x1b[39md'), [
    { text: 'a', style: { color: '#ff5555', fontWeight: 600, fontStyle: 'italic', textDecoration: 'underline' } },
    { text: 'b', style: { color: '#ff5555', fontStyle: 'italic', textDecoration: 'underline' } },
    { text: 'c', style: { color: '#ff5555' } },
    { text: 'd' },
  ]);
});

test('256 colours and true colours, with semicolons or colons', () => {
  assert.deepEqual(
    terminalSegments(
      '\x1b[38;5;196ma\x1b[38;5;244mb\x1b[38;5;2mc\x1b[38;2;1;2;3md\x1b[38:2::4:5:6me\x1b[38:5:196mf',
    ).map(segment => segment.style?.color),
    ['rgb(255, 0, 0)', 'rgb(128, 128, 128)', '#50fa7b', 'rgb(1, 2, 3)', 'rgb(4, 5, 6)', 'rgb(255, 0, 0)'],
  );
});

test('values out of range or cut short change nothing and hide no text', () => {
  for (const code of ['38;5;999', '38;5', '38;2;1;2', '38;2;300;0;0', '38', '777', ';;', '38;9;1'])
    assert.deepEqual(terminalSegments(`a\x1b[${code}mb`), [{ text: 'ab' }], code);
  assert.deepEqual(terminalSegments('a\x1b[38;5;999;32mb'), [
    { text: 'a' },
    { text: 'b', style: { color: '#50fa7b' } },
  ]);
});

test('text on a coloured background stays readable', () => {
  assert.deepEqual(terminalSegments('\x1b[42mPASS\x1b[49m x\x1b[7mswap'), [
    { text: 'PASS', style: { backgroundColor: '#50fa7b', color: '#1e1f29' } },
    { text: ' x' },
    { text: 'swap', style: { backgroundColor: '#f8f8f2', color: '#1e1f29' } },
  ]);
});

test('codes that are not colours never show as text or run', () => {
  assert.equal(text('a\x1b[2Jb\x1b]0;title\x07c\x1b'), 'abc');
});

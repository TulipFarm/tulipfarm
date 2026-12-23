import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleComposerSlash, shouldFocusComposerOnSlash } from '../src/features/chat/composer-focus.ts';

const base = { key: '/', metaKey: false, ctrlKey: false, altKey: false, defaultPrevented: false };

function press(target: unknown, overrides: Record<string, unknown> = {}) {
  let prevented = 0;
  let focused = 0;
  const handled = handleComposerSlash(
    {
      ...base,
      ...overrides,
      target: target as EventTarget,
      preventDefault: () => {
        prevented += 1;
      },
    },
    () => {
      focused += 1;
    },
  );
  return { handled, prevented, focused };
}

test('slash from a non-editable element focuses the composer and prevents the literal slash', () => {
  assert.deepEqual(press({ tagName: 'DIV', isContentEditable: false }), { handled: true, prevented: 1, focused: 1 });
  assert.deepEqual(press({ tagName: 'BODY' }), { handled: true, prevented: 1, focused: 1 });
});

test('slash is ignored inside editable elements', () => {
  for (const target of [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
  ]) {
    assert.deepEqual(press(target), { handled: false, prevented: 0, focused: 0 });
  }
});

test('slash is ignored with modifier keys or other keys', () => {
  const target = { tagName: 'DIV' };
  for (const overrides of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { key: 'a' }]) {
    assert.deepEqual(press(target, overrides), { handled: false, prevented: 0, focused: 0 });
  }
});

test('slash is ignored when already handled', () => {
  assert.equal(shouldFocusComposerOnSlash({ ...base, defaultPrevented: true, target: null }), false);
});

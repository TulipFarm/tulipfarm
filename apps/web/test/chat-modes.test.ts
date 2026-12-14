import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationTurnModes } from '@tulipfarm/conversations/turn-modes';
import {
  activeChatModes,
  activeChatModeSpec,
  isChatMode,
  matchingActiveChatModes,
} from '../src/features/chat/chat-modes.ts';

test('every non-default conversation turn mode is registered for both the mode menu and slash commands', () => {
  const expected = conversationTurnModes.filter(mode => mode !== 'normal');
  assert.deepEqual(
    activeChatModes.map(spec => spec.id),
    expected,
  );
  for (const spec of activeChatModes) {
    assert.ok(spec.label.length > 0);
    assert.ok(spec.slashKeywords.length > 0);
    assert.equal(activeChatModeSpec(spec.id), spec);
    assert.equal(isChatMode(spec.id), true);
  }
  assert.equal(activeChatModeSpec('normal'), null);
  assert.equal(isChatMode('normal'), true);
  assert.equal(isChatMode('unknown'), false);
});

test('matchingActiveChatModes returns all active modes for empty query and filters by keyword prefix', () => {
  assert.deepEqual(
    matchingActiveChatModes('').map(spec => spec.id),
    ['plan', 'code', 'app', 'diagnose'],
  );
  assert.deepEqual(
    matchingActiveChatModes('app').map(spec => spec.id),
    ['app'],
  );
  assert.deepEqual(
    matchingActiveChatModes('AP').map(spec => spec.id),
    ['app'],
  );
  assert.deepEqual(
    matchingActiveChatModes('cod').map(spec => spec.id),
    ['code'],
  );
  assert.deepEqual(
    matchingActiveChatModes('pl').map(spec => spec.id),
    ['plan'],
  );
  assert.deepEqual(
    matchingActiveChatModes('diag').map(spec => spec.id),
    ['diagnose'],
  );
  assert.deepEqual(
    matchingActiveChatModes('deb').map(spec => spec.id),
    ['diagnose'],
  );
  assert.deepEqual(matchingActiveChatModes('zzz'), []);
});

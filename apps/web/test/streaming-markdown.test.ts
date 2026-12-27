import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutOpenLink } from '../src/features/chat/streaming-markdown.ts';

test('a link that is still being written shows its name, not its Markdown', () => {
  for (const [written, shown] of [
    ['- [Inventory', '- Inventory'],
    ['- [Inventory watcher]', '- Inventory watcher'],
    ['- [Inventory watcher](', '- Inventory watcher'],
    ['- [Inventory watcher](/seed/agents/1', '- Inventory watcher'],
    ['- [Inventory watcher](/seed/agents/1)', '- [Inventory watcher](/seed/agents/1)'],
    ['[One](/a) and [Two](/b', '[One](/a) and Two'],
    ['Run `rows[0]', 'Run `rows[0]'],
    ['```ts\nrows[0]', '```ts\nrows[0]'],
    ['`a` then [Two', '`a` then Two'],
    ['- [ ] Task', '- [ ] Task'],
    ['An open [bracket\nthen more', 'An open [bracket\nthen more'],
  ] as const)
    assert.equal(withoutOpenLink(written), shown, written);
});

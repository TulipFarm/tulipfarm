import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRustCommentRatchet, countRustComments } from './check-rust-comments.ts';

test('countRustComments counts line, doc, and nested block comments while ignoring strings and lifetimes', () => {
  const sample = [
    '//! module doc',
    '/// item doc',
    "fn foo<'a>(s: &'a str) -> &'a str {",
    '    let a = "// not a comment";',
    '    let b = r#"/* also not a comment */"#;',
    "    let c = '/';",
    '    // real line comment',
    '    /* outer /* nested */ still comment */',
    '    s',
    '}',
  ].join('\n');

  assert.deepEqual(countRustComments(sample), { count: 4, lines: 4 });
});

test('checkRustCommentRatchet rejects additions and stale budgets', () => {
  assert.deepEqual(checkRustCommentRatchet({ 'a.rs': 2 }, { 'a.rs': 2 }), []);

  const added = checkRustCommentRatchet({ 'a.rs': 3, 'new.rs': 1 }, { 'a.rs': 2 });
  assert.equal(added.length, 2);
  assert(added[0].includes('found 3 Rust comment(s), ratchet allows 2'));
  assert(added[1].includes('found 1 Rust comment(s), ratchet allows 0'));

  const stale = checkRustCommentRatchet({ 'a.rs': 1 }, { 'a.rs': 2, 'deleted.rs': 1 });
  assert.equal(stale.length, 2);
  assert(stale[0].includes('ratchet down'));
  assert(stale[1].includes('ratchet down'));
});

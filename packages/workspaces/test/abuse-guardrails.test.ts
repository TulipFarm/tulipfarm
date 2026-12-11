import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalEmail } from '../src/canonical-email.ts';
import { disposableEmailBlockingEnabled, disposableEmailDomains, isDisposableEmail } from '../src/disposable-email.ts';

test('canonicalEmail strips plus aliases on major consumer providers while preserving dots outside Gmail', () => {
  assert.equal(canonicalEmail('A.B+tag@googlemail.com'), 'ab@gmail.com');
  assert.equal(canonicalEmail('alice.smith+alias@outlook.com'), 'alice.smith@outlook.com');
  assert.equal(canonicalEmail('bob+123@hotmail.com'), 'bob@hotmail.com');
  assert.equal(canonicalEmail('carol+test@live.com'), 'carol@live.com');
  assert.equal(canonicalEmail('dan+x@icloud.com'), 'dan@icloud.com');
  assert.equal(canonicalEmail('eve+y@proton.me'), 'eve@proton.me');
  assert.equal(canonicalEmail('frank+z@fastmail.com'), 'frank@fastmail.com');
  assert.equal(canonicalEmail('+empty@outlook.com'), '+empty@outlook.com');
  assert.equal(canonicalEmail('user+tag@company.example'), 'user+tag@company.example');
});

test('isDisposableEmail flags built-in disposable domains, subdomains, and configured extra domains', () => {
  assert.equal(isDisposableEmail('person@mailinator.com'), true);
  assert.equal(isDisposableEmail('person@sub.mailinator.com'), true);
  assert.equal(isDisposableEmail('person@gmail.com'), false);
  assert.equal(isDisposableEmail('person@example.com'), false);
  assert.equal(isDisposableEmail('invalid-email'), false);

  const extra = disposableEmailDomains({ DISPOSABLE_EMAIL_DOMAINS: ' temp.example , .burner.test. ' });
  assert.equal(isDisposableEmail('user@temp.example', extra), true);
  assert.equal(isDisposableEmail('user@a.burner.test', extra), true);
  assert.equal(isDisposableEmail('user@other.example', extra), false);

  assert.equal(disposableEmailBlockingEnabled({}), true);
  assert.equal(disposableEmailBlockingEnabled({ BLOCK_DISPOSABLE_EMAILS: 'false' }), false);
  assert.equal(disposableEmailBlockingEnabled({ BLOCK_DISPOSABLE_EMAILS: 'true' }), true);
});

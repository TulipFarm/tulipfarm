import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { disposableEmailDomains, isDisposableEmail } from '../src/disposable-email.ts';

describe('disposable-email', () => {
  it('blocks known disposable email domains and their subdomains', () => {
    for (const domain of [
      'mailinator.com',
      'guerrillamail.com',
      '10minutemail.com',
      'lazago.com',
      'funboku.com',
      'linuzer.com',
      'mitsibishi.com',
      'smailr.com',
      'fraspel.com',
      'yetianyi.cv',
    ]) {
      assert.equal(isDisposableEmail(`user@${domain}`), true, `expected ${domain} to be blocked`);
      assert.equal(isDisposableEmail(`user@sub.${domain}`), true, `expected sub.${domain} to be blocked`);
    }
  });

  it('blocks shared alias domains that give one person unlimited addresses', () => {
    for (const domain of ['simplelogin.com', 'aleeas.com', '8alias.com', 'dralias.com', 'slmail.me', 'passmail.net']) {
      assert.equal(isDisposableEmail(`user@${domain}`), true, `expected ${domain} to be blocked`);
    }
  });

  it('allows legitimate email providers, privacy relays, and educational/government domains', () => {
    for (const address of [
      'user@gmail.com',
      'user@outlook.com',
      'user@icloud.com',
      'user@proton.me',
      'user@fastmail.com',
      'user@hey.com',
      'user@duck.com',
      'user@privaterelay.appleid.com',
      'user@tulipfarm.ai',
      'user@example.com',
      'student@stanford.edu',
      'contact@agency.gov',
    ]) {
      assert.equal(isDisposableEmail(address), false, `expected ${address} to be allowed`);
    }
  });

  it('supports extra domains from DISPOSABLE_EMAIL_DOMAINS', () => {
    const extra = disposableEmailDomains({ DISPOSABLE_EMAIL_DOMAINS: 'custom-temp.example, .another.example.' });
    assert.equal(isDisposableEmail('user@custom-temp.example', extra), true);
    assert.equal(isDisposableEmail('user@mail.another.example', extra), true);
    assert.equal(isDisposableEmail('user@other.example', extra), false);
  });
});

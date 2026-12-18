import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localModeAllowed } from '../src/better-auth.ts';
import { localPlanSources } from '../src/dev-plans.ts';

test('localModeAllowed requires TULIPFARM_LOCAL_MODE=true, no email transport, and loopback origins', () => {
  assert.equal(
    localModeAllowed({
      NODE_ENV: 'production',
      TULIPFARM_LOCAL_MODE: 'true',
      BETTER_AUTH_URL: 'http://127.0.0.1:3080',
      WEB_ORIGIN: 'http://127.0.0.1:3080',
    }),
    true,
  );
  assert.equal(
    localModeAllowed({
      NODE_ENV: 'production',
      TULIPFARM_LOCAL_MODE: 'true',
      BETTER_AUTH_URL: 'http://localhost:3080',
      WEB_ORIGIN: 'http://localhost:3080',
    }),
    true,
  );
  assert.equal(
    localModeAllowed({
      NODE_ENV: 'production',
      TULIPFARM_LOCAL_MODE: 'false',
      BETTER_AUTH_URL: 'http://127.0.0.1:3080',
      WEB_ORIGIN: 'http://127.0.0.1:3080',
    }),
    false,
  );
  assert.equal(
    localModeAllowed({
      NODE_ENV: 'production',
      TULIPFARM_LOCAL_MODE: 'true',
      BETTER_AUTH_URL: 'https://app.example.com',
      WEB_ORIGIN: 'https://app.example.com',
    }),
    false,
  );
  assert.equal(
    localModeAllowed({
      NODE_ENV: 'production',
      TULIPFARM_LOCAL_MODE: 'true',
      SMTP_HOST: 'smtp.example.com',
      BETTER_AUTH_URL: 'http://127.0.0.1:3080',
      WEB_ORIGIN: 'http://127.0.0.1:3080',
    }),
    false,
  );
});

test('localPlanSources reads static user-approved local plan tokens only', () => {
  const sources = localPlanSources({
    TULIPFARM_LOCAL_COPILOT_TOKEN: 'gho_example_token',
    TULIPFARM_LOCAL_CLAUDE_TOKEN: 'sk-ant-oat01-example',
  });
  assert.deepEqual(sources.get('copilot'), { token: 'gho_example_token' });
  assert.deepEqual(sources.get('claude'), { token: 'sk-ant-oat01-example' });
  assert.equal(localPlanSources({}).size, 0);
});

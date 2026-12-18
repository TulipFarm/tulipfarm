import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  byokEndpointProblem,
  isPrivateModelIp,
  modelEndpointHosts,
  modelEndpointProblem,
  modelEndpointShapeProblem,
  normalizeModelEndpoint,
} from '../src/model-endpoints.ts';

const dev = {
  NODE_ENV: 'development',
  MODEL_ENDPOINT_HOSTS: 'localhost,127.0.0.1,::1,gateway.example.com',
};

test('http is allowed only for allowlisted loopback hosts outside production', () => {
  for (const endpoint of ['http://localhost:11434/v1/', 'http://127.0.0.1:8000/', 'http://[::1]:8000/v1/'])
    assert.equal(modelEndpointProblem('openai-compatible', endpoint, dev), null, endpoint);
  assert.equal(
    modelEndpointProblem('openai-compatible', 'http://localhost:11434/v1/', {
      ...dev,
      NODE_ENV: 'production',
    }),
    'must use https in production',
  );
  assert.equal(
    modelEndpointProblem('openai', 'http://gateway.example.com/v1/', dev),
    'must use https (http is allowed only for localhost)',
  );
  assert.equal(
    modelEndpointProblem('openai-compatible', 'http://localhost:11434/v1/', {
      NODE_ENV: 'development',
    }),
    'host localhost is not in MODEL_ENDPOINT_HOSTS',
  );
});

test('a host outside MODEL_ENDPOINT_HOSTS never receives a credential', () => {
  assert.equal(
    modelEndpointProblem('openai', 'https://evil.example.com/v1/', dev),
    'host evil.example.com is not in MODEL_ENDPOINT_HOSTS',
  );
  assert.equal(
    modelEndpointProblem('anthropic', 'https://gateway.example.com.evil.test/', dev),
    'host gateway.example.com.evil.test is not in MODEL_ENDPOINT_HOSTS',
  );
  assert.equal(modelEndpointProblem('anthropic', 'https://gateway.example.com:8443/anthropic/', dev), null);
  assert.match(modelEndpointProblem('openai', 'https://gateway.example.com/', {}), /not in MODEL_ENDPOINT_HOSTS/);
});

test('built-in provider and Azure resource hosts are allowed without an allowlist entry', () => {
  for (const [provider, endpoint] of [
    ['anthropic', 'https://api.anthropic.com/'],
    ['openai', 'https://api.openai.com/'],
    ['openai', 'https://api.openai.com/v1/'],
    ['xai', 'https://api.x.ai/'],
    ['google', 'https://generativelanguage.googleapis.com/'],
    ['azure', 'https://acme.openai.azure.com/'],
    ['azure', 'https://acme.services.ai.azure.com/'],
  ])
    assert.equal(modelEndpointProblem(provider, endpoint, { NODE_ENV: 'production' }), null, endpoint);
  assert.match(modelEndpointProblem('anthropic', 'https://api.openai.com/', {}), /not in MODEL_ENDPOINT_HOSTS/);
  assert.match(
    modelEndpointProblem('openai-compatible', 'https://api.openai.com/v1/', {}),
    /not in MODEL_ENDPOINT_HOSTS/,
  );
  assert.match(modelEndpointProblem('azure', 'https://acme.openai.azure.com:444/', {}), /not in MODEL_ENDPOINT_HOSTS/);
});

test('URLs with credentials, a query or a fragment are rejected', () => {
  for (const endpoint of [
    'https://user:pass@gateway.example.com/',
    'https://user@gateway.example.com/',
    'https://:secret@api.openai.com/',
  ]) {
    assert.equal(modelEndpointShapeProblem(endpoint), 'must not contain credentials', endpoint);
    assert.equal(modelEndpointProblem('openai', endpoint, dev), 'must not contain credentials', endpoint);
  }
  for (const endpoint of [
    'https://gateway.example.com/?key=1',
    'https://gateway.example.com/#x',
    'https://a.example/?',
  ])
    assert.equal(modelEndpointShapeProblem(endpoint), 'must not have a query or fragment', endpoint);
  assert.equal(modelEndpointShapeProblem('ftp://gateway.example.com/'), 'must use https');
  assert.equal(modelEndpointShapeProblem('gateway.example.com'), 'is not a URL');
  assert.equal(
    modelEndpointProblem('openai', 'https://gateway.example.com/v1', dev),
    'must be normalized with a trailing slash',
  );
});

test('endpoints normalize to origin plus a slash-terminated path', () => {
  assert.equal(normalizeModelEndpoint('https://Gateway.Example.com'), 'https://gateway.example.com/');
  assert.equal(normalizeModelEndpoint('https://gateway.example.com:443/openai'), 'https://gateway.example.com/openai/');
  assert.equal(normalizeModelEndpoint('http://localhost:11434/v1/'), 'http://localhost:11434/v1/');
});

test('MODEL_ENDPOINT_HOSTS takes host names with optional port and ;http opt-in', () => {
  assert.deepEqual(
    [
      ...modelEndpointHosts({
        MODEL_ENDPOINT_HOSTS: ' A.example.com, [::1] ,,b.example,host.docker.internal:11434;http',
      }),
    ],
    ['a.example.com', '::1', 'b.example', 'host.docker.internal'],
  );
  assert.equal(modelEndpointHosts({}).size, 0);
  for (const value of [
    'https://a.example.com',
    'a.example.com/v1',
    '*.example.com',
    'a.example.com;ftp',
    'a.example.com:0',
  ])
    assert.throws(() => modelEndpointHosts({ MODEL_ENDPOINT_HOSTS: value }), /MODEL_ENDPOINT_HOSTS:/);
});

test('explicit ;http in MODEL_ENDPOINT_HOSTS permits local HTTP model servers in production', () => {
  const prod = {
    NODE_ENV: 'production',
    MODEL_ENDPOINT_HOSTS: 'host.docker.internal:11434;http,host.docker.internal:1234',
  };
  assert.equal(modelEndpointProblem('openai-compatible', 'http://host.docker.internal:11434/v1/', prod), null);
  assert.equal(
    modelEndpointProblem('openai-compatible', 'http://host.docker.internal:1234/v1/', prod),
    'must use https (http is allowed only for localhost)',
  );
  assert.equal(
    modelEndpointProblem('openai-compatible', 'http://host.docker.internal:9999/v1/', prod),
    'must use https (http is allowed only for localhost)',
  );
  assert.equal(modelEndpointProblem('openai-compatible', 'https://host.docker.internal:1234/v1/', prod), null);
});

test('named BYOK providers are pinned to their built-in endpoints and custom endpoints enforce SSRF policy', () => {
  assert.equal(modelEndpointProblem('byok-anthropic', 'https://api.anthropic.com/', {}), null);
  assert.equal(
    modelEndpointProblem('byok-anthropic', 'https://evil.example.com/', dev),
    'must be https://api.anthropic.com/',
  );
  assert.equal(modelEndpointProblem('byok-openai-compatible', 'https://openrouter.ai/api/v1/', {}), null);
  assert.equal(
    byokEndpointProblem('https://169.254.169.254/v1/', { NODE_ENV: 'production' }),
    'must not target a private or internal address',
  );
  assert.equal(
    byokEndpointProblem('https://127.0.0.1/v1/', { NODE_ENV: 'production' }),
    'must not target a loopback address in production',
  );
  assert.equal(byokEndpointProblem('http://localhost:11434/v1/', { NODE_ENV: 'development' }), null);
  assert.equal(
    byokEndpointProblem('https://internal.local/v1/', { NODE_ENV: 'production' }),
    'must not target a private or internal address',
  );
  assert.equal(
    byokEndpointProblem('http://openrouter.ai/api/v1/', { NODE_ENV: 'production' }),
    'must use https (http is allowed only for localhost)',
  );
  assert.equal(isPrivateModelIp('100.64.0.1'), true);
  assert.equal(isPrivateModelIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateModelIp('1.1.1.1'), false);
});

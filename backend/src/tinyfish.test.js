'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTinyFishInput, runTinyFishAutomation, getTinyFishStatus, TinyFishError } = require('./tinyfish');

const env = {
  TINYFISH_API_KEY: 'test-only-key',
  TINYFISH_ALLOWED_DOMAINS: 'example.com'
};

test('TinyFish status never exposes credentials', () => {
  const status = getTinyFishStatus(env);
  assert.deepEqual(status, {
    configured: true,
    allowedDomainsConfigured: true,
    provider: 'tinyfish-agent',
    mode: 'admin-only',
    sendsPatientData: false
  });
  assert.equal(JSON.stringify(status).includes('test-only-key'), false);
});

test('accepts HTTPS URLs only on exact allowlisted hosts', () => {
  assert.deepEqual(validateTinyFishInput({
    url: 'https://example.com/pricing',
    goal: 'Read the public pricing page and summarize the listed plans.'
  }, env), {
    url: 'https://example.com/pricing',
    goal: 'Read the public pricing page and summarize the listed plans.'
  });
  for (const url of [
    'http://example.com',
    'https://sub.example.com',
    'https://localhost',
    'https://127.0.0.1',
    'https://user:pass@example.com',
    'https://example.com:8443'
  ]) {
    assert.throws(() => validateTinyFishInput({ url, goal: 'Read the public pricing page.' }, env), TinyFishError);
  }
});

test('rejects patient information and personal contact details before network access', () => {
  assert.throws(() => validateTinyFishInput({
    url: 'https://example.com',
    goal: 'Review patient symptoms and recommend a diagnosis.'
  }, env), /Healthcare or patient-related/);
  assert.throws(() => validateTinyFishInput({
    url: 'https://example.com',
    goal: 'Contact me at person@example.com'
  }, env), /Personal contact details/);
});

test('TinyFish request uses server API key and sends bounded public-web request', async () => {
  let captured;
  const result = await runTinyFishAutomation({
    url: 'https://example.com',
    goal: 'Summarize the public company about page.'
  }, {
    env,
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({
        run_id: 'run_test_123',
        status: 'COMPLETED',
        result: { summary: 'Public page summary' }
      }) };
    }
  });
  assert.equal(captured.url, 'https://agent.tinyfish.ai/v1/automation/run');
  assert.equal(captured.options.headers['X-API-Key'], 'test-only-key');
  assert.deepEqual(JSON.parse(captured.options.body), {
    url: 'https://example.com/',
    goal: 'Summarize the public company about page.',
    agent_config: { max_duration_seconds: 40 }
  });
  assert.deepEqual(result, {
    runId: 'run_test_123',
    status: 'COMPLETED',
    result: { summary: 'Public page summary' },
    error: null
  });
});

test('missing API key fails closed', async () => {
  await assert.rejects(
    runTinyFishAutomation({ url: 'https://example.com', goal: 'Read the public page.' }, {
      env: { TINYFISH_ALLOWED_DOMAINS: 'example.com' },
      fetchImpl: async () => { throw new Error('network must not be called'); }
    }),
    error => error.statusCode === 503
  );
});

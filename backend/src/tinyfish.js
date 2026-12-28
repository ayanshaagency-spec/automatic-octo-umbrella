'use strict';

const API_URL = 'https://agent.tinyfish.ai/v1/automation/run';
const MAX_GOAL_LENGTH = 1200;
const MAX_RESPONSE_BYTES = 32 * 1024;
const BLOCKED_GOAL_TERMS = /\\b(patient|patient record|medical record|health record|medical history|symptom|diagnos(?:is|e)|prescription|medication|treatment|appointment|lab result|insurance claim|date of birth|aadhaar|pan number)\\b/i;
const BLOCKED_URL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

class TinyFishError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'TinyFishError';
    this.statusCode = statusCode;
  }
}

function getAllowedHosts(env = process.env) {
  return String(env.TINYFISH_ALLOWED_DOMAINS || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

function validateTinyFishInput({ url, goal }, env = process.env) {
  if (typeof url !== 'string' || url.length > 2048) {
    throw new TinyFishError('A valid target URL is required', 422);
  }
  let target;
  try { target = new URL(url); } catch { throw new TinyFishError('Target URL must be valid', 422); }
  if (target.protocol !== 'https:' || target.username || target.password || target.port) {
    throw new TinyFishError('Target URL must use HTTPS without embedded credentials or custom ports', 422);
  }
  const host = target.hostname.toLowerCase().replace(/\\.$/, '');
  if (!host || BLOCKED_URL_HOSTS.has(host) || /^\\d{1,3}(\\.\\d{1,3}){3}$/.test(host) || host.includes(':')) {
    throw new TinyFishError('Private, local and IP-literal targets are not allowed', 422);
  }
  const allowed = getAllowedHosts(env);
  if (!allowed.length || !allowed.includes(host)) {
    throw new TinyFishError('Target domain is not in TINYFISH_ALLOWED_DOMAINS', 403);
  }
  if (typeof goal !== 'string' || !goal.trim() || goal.trim().length > MAX_GOAL_LENGTH) {
    throw new TinyFishError('Goal must contain 1 to 1200 characters', 422);
  }
  if (BLOCKED_GOAL_TERMS.test(goal)) {
    throw new TinyFishError('Healthcare or patient-related information cannot be sent to TinyFish', 422);
  }
  if (/\\b\\+?\\d[\\d\\s().-]{8,}\\d\\b/.test(goal) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/i.test(goal)) {
    throw new TinyFishError('Personal contact details cannot be sent to TinyFish', 422);
  }
  return { url: target.toString(), goal: goal.trim() };
}

function getTinyFishStatus(env = process.env) {
  return {
    configured: Boolean(String(env.TINYFISH_API_KEY || '').trim()),
    allowedDomainsConfigured: getAllowedHosts(env).length > 0,
    provider: 'tinyfish-agent',
    mode: 'admin-only',
    sendsPatientData: false
  };
}

async function runTinyFishAutomation(input, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const apiKey = String(env.TINYFISH_API_KEY || '').trim();
  if (!apiKey) throw new TinyFishError('TinyFish is not configured', 503);
  const safeInput = validateTinyFishInput(input, env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetchImpl(API_URL, {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...safeInput,
        agent_config: { max_duration_seconds: 40 }
      }),
      signal: controller.signal
    });
    const raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new TinyFishError('TinyFish response exceeded the allowed size', 502);
    }
    if (!response.ok) {
      throw new TinyFishError(response.status === 401 || response.status === 403
        ? 'TinyFish rejected the configured credentials or request'
        : 'TinyFish automation request failed', 502);
    }
    let data;
    try { data = JSON.parse(raw); } catch { throw new TinyFishError('TinyFish returned an invalid response', 502); }
    return {
      runId: typeof data.run_id === 'string' ? data.run_id : null,
      status: typeof data.status === 'string' ? data.status : 'UNKNOWN',
      result: data.result ?? null,
      error: data.error ? { message: 'TinyFish reported that the automation did not complete' } : null
    };
  } catch (error) {
    if (error instanceof TinyFishError) throw error;
    if (error?.name === 'AbortError') throw new TinyFishError('TinyFish request timed out', 504);
    throw new TinyFishError('TinyFish service is temporarily unavailable', 502);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { TinyFishError, getTinyFishStatus, validateTinyFishInput, runTinyFishAutomation };

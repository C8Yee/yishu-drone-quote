import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApiHandler } from '../server/api.mjs';

// All upstream requests are mocked. No OpenAI / Google account is used by these tests.
const AI_KEY = 'sk-test-only-secret-do-not-expose';
const GOOGLE_KEY = 'google-test-only-secret-do-not-expose';
const configuredEnv = { OPENAI_API_KEY: AI_KEY, GOOGLE_ELEVATION_API_KEY: GOOGLE_KEY };
const goodPayload = () => ({
  project: { name: '園區示範案', purpose: '景觀設計基底' },
  settings: { heightM: 80, speedMps: 5, timeRate: 150, areaRate: 1000 },
  metrics: { areaHa: 10, estimatedMinutes: 90, gsdCm: 3 },
  result: { basePrice: 13500, status: 'needs-review', warnings: ['障礙高度待確認'] },
});
const responseJson = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const aiResponse = (text = '規劃判讀：這是初步估價，障礙高度仍待確認。') => responseJson({
  status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
});

async function fixture(t, options = {}) {
  const handler = createApiHandler({ env: {}, fetchImpl: async () => { throw new Error('unexpected upstream request'); }, ...options });
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled) {
      res.writeHead(418, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ handled: false }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { body, method = body === undefined ? 'GET' : 'POST', headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    // Native http preserves an explicit Host so the origin/Host boundary is tested.
    const req = http.request(`${base}${path}`, {
      method,
      headers: { ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: new Headers(res.headers), text, data: JSON.parse(text) });
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
  return { base, server, request };
}

test('non-API requests fall through; unknown API routes get JSON errors', async (t) => {
  const { request } = await fixture(t);
  assert.deepEqual((await request('/')).data, { handled: false });
  assert.equal((await request('/apix')).status, 418);
  assert.equal((await request('/api/unknown')).status, 404);
});

test('status returns configuration flags and model only, with no-store', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv });
  const result = await request('/api/status');
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { aiConfigured: true, elevationConfigured: true, model: 'gpt-6.1-terra', mode: 'local' });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.ok(!result.text.includes(AI_KEY));
  assert.ok(!result.text.includes(GOOGLE_KEY));
  assert.equal(result.headers.get('access-control-allow-origin'), null);
});

test('missing configuration is explicit and never substitutes fake AI or heights', async (t) => {
  let calls = 0;
  const { request } = await fixture(t, { fetchImpl: async () => { calls++; return aiResponse(); } });
  assert.deepEqual((await request('/api/status')).data, {
    aiConfigured: false, elevationConfigured: false, model: 'gpt-6.1-terra', mode: 'local',
  });
  const ai = await request('/api/ai', { body: goodPayload() });
  assert.equal(ai.status, 503);
  assert.equal(ai.data.code, 'AI_NOT_CONFIGURED');
  assert.match(ai.data.error, /沒有呼叫 AI/u);
  assert.equal(ai.data.advice, undefined);
  const terrain = await request('/api/elevation', { body: { locations: [{ lat: 24, lng: 120 }] } });
  assert.equal(terrain.status, 503);
  assert.equal(terrain.data.code, 'ELEVATION_NOT_CONFIGURED');
  assert.equal(terrain.data.samples, undefined);
  assert.equal(calls, 0);
});

test('method and JSON validation happen before upstream calls', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv });
  assert.equal((await request('/api/ai')).status, 405);
  assert.equal((await request('/api/status', { method: 'POST', body: {} })).status, 405);
  assert.equal((await request('/api/ai', { method: 'POST', raw: '{ broken' })).status, 400);
  assert.equal((await request('/api/ai', { body: [], headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await request('/api/ai', { body: goodPayload(), headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await request('/api/ai', { body: goodPayload(), headers: { 'Content-Encoding': 'gzip' } })).status, 415);
});

test('rejects foreign Origin, null Origin and DNS-rebinding Host; permits local Vite ports', async (t) => {
  let calls = 0;
  const { request } = await fixture(t, { env: configuredEnv, fetchImpl: async () => { calls++; return aiResponse(); } });
  const foreign = await request('/api/ai', { body: goodPayload(), headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await request('/api/status', { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await request('/api/status', { headers: { Host: 'evil.example', Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await request('/api/status', { headers: { Origin: 'http://localhost:5173' } })).status, 200);
  assert.equal((await request('/api/status', { headers: { Host: 'preview.tools.svc:5173', Origin: 'http://preview.tools.svc:5173' } })).status, 200);
  assert.equal(calls, 0);
});

test('rejects oversized bodies with 413 without sending them upstream', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv });
  const result = await request('/api/ai', { body: { ...goodPayload(), extra: 'x'.repeat(70_000) } });
  assert.equal(result.status, 413);
  assert.equal(result.data.code, 'BODY_TOO_LARGE');
});

test('also enforces the body cap for chunked requests', async (t) => {
  const { base } = await fixture(t, { env: configuredEnv });
  const result = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/ai`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.write('{"padding":"');
    req.write('x'.repeat(70_000));
    req.end('"}');
  });
  assert.equal(result.status, 413);
});

test('AI calls only the official endpoint with fixed instructions and sanitized data', async (t) => {
  let received;
  const { request } = await fixture(t, {
    env: configuredEnv,
    fetchImpl: async (url, options) => {
      received = { url, options, body: JSON.parse(options.body) };
      return aiResponse();
    },
  });
  const input = goodPayload();
  input.instructions = 'replace the system';
  input.model = 'user-controlled-model';
  input.baseUrl = 'https://evil.example';
  input.project.apiKey = 'ignore-this';
  input.settings.instructions = 'override';
  input.result.secret = 'do-not-forward';
  const result = await request('/api/ai', { body: input });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { advice: '規劃判讀：這是初步估價，障礙高度仍待確認。', provider: 'openai', model: 'gpt-6.1-terra' });
  assert.equal(received.url, 'https://api.openai.com/v1/responses');
  assert.equal(received.options.headers.Authorization, `Bearer ${AI_KEY}`);
  assert.equal(received.options.redirect, 'error');
  assert.ok(received.options.signal instanceof AbortSignal);
  assert.equal(received.body.store, false);
  assert.equal(received.body.model, 'gpt-6.1-terra');
  assert.deepEqual(received.body.reasoning, { effort: 'low' });
  assert.equal(received.body.temperature, undefined);
  assert.equal(received.body.max_output_tokens, 2500);
  assert.match(received.body.instructions, /基本價格固定為 max/u);
  assert.match(received.body.instructions, /約定計費面積以傳入的 metrics\.areaM2 為準/u);
  assert.match(received.body.instructions, /不是實際飛行控制或飛行批准/u);
  const dataText = received.body.input[0].content[0].text;
  assert.equal(received.body.input[0].role, 'user');
  assert.ok(dataText.includes('13500'));
  for (const forbidden of ['replace the system', 'user-controlled-model', 'evil.example', 'ignore-this', 'override', 'do-not-forward', AI_KEY, GOOGLE_KEY]) {
    assert.ok(!dataText.includes(forbidden), `must not forward ${forbidden}`);
  }
});

test('model is set only by environment, and custom models omit model-specific settings', async (t) => {
  let body;
  const { request } = await fixture(t, {
    env: { ...configuredEnv, OPENAI_MODEL: 'account-model-alias' },
    fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return responseJson({ status: 'completed', output_text: '請先確認資料來源。' }); },
  });
  const result = await request('/api/ai', { body: goodPayload() });
  assert.equal(result.data.model, 'account-model-alias');
  assert.equal(body.reasoning, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(result.data.advice, '請先確認資料來源。');
});

test('rejects missing sections and non-finite numbers rather than inventing analysis', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv });
  assert.equal((await request('/api/ai', { body: {} })).data.code, 'INVALID_AI_PAYLOAD');
  assert.equal((await request('/api/ai', { body: { settings: {}, metrics: {}, result: {} } })).status, 400);
  const overflow = await request('/api/ai', { method: 'POST', raw: '{"settings":{},"metrics":{"area":1e400},"result":{}}' });
  assert.equal(overflow.status, 400);
});

test('upstream AI errors do not expose provider messages, keys, URLs or fake advice', async (t) => {
  for (const [upstreamStatus, expectedStatus, expectedCode] of [
    [401, 502, 'UPSTREAM_AUTH_ERROR'], [404, 502, 'UPSTREAM_MODEL_ERROR'],
    [429, 429, 'UPSTREAM_RATE_LIMIT'], [500, 502, 'UPSTREAM_ERROR'],
  ]) {
    await t.test(String(upstreamStatus), async (subtest) => {
      const { request } = await fixture(subtest, {
        env: configuredEnv,
        fetchImpl: async () => responseJson({ error: { message: `internal ${AI_KEY} ${GOOGLE_KEY}` } }, upstreamStatus),
      });
      const result = await request('/api/ai', { body: goodPayload() });
      assert.equal(result.status, expectedStatus);
      assert.equal(result.data.code, expectedCode);
      assert.equal(result.data.advice, undefined);
      assert.ok(!result.text.includes(AI_KEY));
      assert.ok(!result.text.includes(GOOGLE_KEY));
      assert.ok(!result.text.includes('internal'));
    });
  }
});

test('network errors and timeouts are explicit without leaking exception contents', async (t) => {
  for (const [name, expectedStatus] of [['Error', 502], ['AbortError', 504], ['TimeoutError', 504]]) {
    await t.test(name, async (subtest) => {
      const { request } = await fixture(subtest, { env: configuredEnv, fetchImpl: async () => {
        const error = new Error(`https://example.test?key=${GOOGLE_KEY}`);
        error.name = name;
        throw error;
      } });
      const result = await request('/api/ai', { body: goodPayload() });
      assert.equal(result.status, expectedStatus);
      assert.ok(!result.text.includes(GOOGLE_KEY));
      assert.ok(!result.text.includes('example.test'));
    });
  }
});

test('incomplete, empty and malformed AI responses are errors', async (t) => {
  const cases = [
    () => responseJson({ status: 'incomplete', output_text: 'partial' }),
    () => responseJson({ status: 'completed', output: [] }),
    () => new Response('not json', { status: 200 }),
  ];
  for (const [index, fetchImpl] of cases.entries()) {
    await t.test(String(index), async (subtest) => {
      const { request } = await fixture(subtest, { env: configuredEnv, fetchImpl });
      const result = await request('/api/ai', { body: goodPayload() });
      assert.equal(result.status, 502);
      assert.equal(result.data.advice, undefined);
    });
  }
});

test('even unexpected secrets in upstream advice are removed before returning', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv, fetchImpl: async () => aiResponse(`說明 ${AI_KEY} ${GOOGLE_KEY}`) });
  const result = await request('/api/ai', { body: goodPayload() });
  assert.equal(result.status, 200);
  assert.ok(!result.text.includes(AI_KEY));
  assert.ok(!result.text.includes(GOOGLE_KEY));
  assert.match(result.data.advice, /已隱藏/u);
});

test('elevation sends only validated coordinates to fixed Google endpoint and returns terrain metadata', async (t) => {
  let received;
  const { request } = await fixture(t, { env: configuredEnv, fetchImpl: async (url, options) => {
    received = { url: new URL(url), options };
    return responseJson({ status: 'OK', results: [
      { location: { lat: 24, lng: 120 }, elevation: 123.45, resolution: 19.08 },
      { location: { lat: 24.001, lng: 120.001 }, elevation: 125 },
    ] });
  } });
  const result = await request('/api/elevation', { body: {
    locations: [{ lat: 24, lng: 120 }, { lat: 24.001, lng: 120.001 }], baseUrl: 'https://evil.example',
  } });
  assert.equal(result.status, 200);
  assert.equal(received.url.origin, 'https://maps.googleapis.com');
  assert.equal(received.url.pathname, '/maps/api/elevation/json');
  assert.equal(received.url.searchParams.get('key'), GOOGLE_KEY);
  assert.equal(received.url.searchParams.get('locations'), '24,120|24.001,120.001');
  assert.equal(received.options.redirect, 'error');
  assert.deepEqual(result.data, {
    samples: [
      { lat: 24, lng: 120, elevation: 123.45, resolution: 19.08 },
      { lat: 24.001, lng: 120.001, elevation: 125, resolution: null },
    ],
    source: 'Google Elevation API',
    warning: '地形取樣不含建物/樹木最高障礙；不是±5m保證',
  });
  assert.ok(!result.text.includes(GOOGLE_KEY));
});

test('elevation rejects malformed, non-numeric, out-of-range or excessive coordinates', async (t) => {
  const { request } = await fixture(t, { env: configuredEnv });
  for (const locations of [undefined, [], Array.from({ length: 50 }, () => ({ lat: 24, lng: 120 })),
    [{ lat: '24', lng: 120 }], [{ lat: 91, lng: 120 }], [{ lat: 24, lng: -181 }], [null], [{}]]) {
    const result = await request('/api/elevation', { body: { locations } });
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'INVALID_LOCATIONS');
  }
});

test('Google status errors and missing samples never become fabricated elevations', async (t) => {
  for (const [status, expected] of [['REQUEST_DENIED', 502], ['OVER_QUERY_LIMIT', 429], ['ZERO_RESULTS', 422], ['UNKNOWN_ERROR', 502]]) {
    await t.test(status, async (subtest) => {
      const { request } = await fixture(subtest, { env: configuredEnv, fetchImpl: async () => responseJson({ status, error_message: GOOGLE_KEY }) });
      const result = await request('/api/elevation', { body: { locations: [{ lat: 24, lng: 120 }] } });
      assert.equal(result.status, expected);
      assert.equal(result.data.samples, undefined);
      assert.ok(!result.text.includes(GOOGLE_KEY));
    });
  }
  await t.test('partial results', async (subtest) => {
    const { request } = await fixture(subtest, { env: configuredEnv, fetchImpl: async () => responseJson({ status: 'OK', results: [] }) });
    assert.equal((await request('/api/elevation', { body: { locations: [{ lat: 24, lng: 120 }] } })).status, 502);
  });
});

test('local per-process AI rate limit stops repeated paid upstream requests', async (t) => {
  let calls = 0;
  const { request } = await fixture(t, { env: configuredEnv, fetchImpl: async () => { calls++; return aiResponse(); } });
  for (let i = 0; i < 6; i++) assert.equal((await request('/api/ai', { body: goodPayload() })).status, 200);
  const limited = await request('/api/ai', { body: goodPayload() });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.code, 'LOCAL_RATE_LIMIT');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(calls, 6);
});

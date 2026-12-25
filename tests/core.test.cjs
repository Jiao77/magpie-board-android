const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const src = readFileSync(join(__dirname, '../app/src/main/assets/js/core.js'), 'utf8');
function setup(bridge) {
  const listeners = new Map();
  const window = { AndroidBridge: bridge, addEventListener: (type, handler) => listeners.set(type, handler) };
  vm.runInNewContext(src, { window, URL, setTimeout, clearTimeout });
  return { ...window.MagpieCore, deliver: value => listeners.get('message')({ data: JSON.stringify(value) }) };
}

test('gateway URL supports LAN, HTTPS with a base path, and IPv6; rejects ambiguous inputs', () => {
  const { normalizeGatewayUrl: parse } = setup();
  assert.equal(parse(' http://192.168.1.10:3425/ '), 'http://192.168.1.10:3425');
  assert.equal(parse('HTTPS://Example.org/board///'), 'https://example.org/board');
  assert.equal(parse('http://[fd00::1]:3425'), 'http://[fd00::1]:3425');
  for (const invalid of ['file:///local', 'example.org', 'https://name@example.org', 'https://example.org/?token=x', 'https://example.org/#', 'http://example.org:0']) {
    assert.throws(() => parse(invalid), /HTTP/);
  }
});

test('overlapping fetches share a request; later routing refreshes read a fresh ledger', async () => {
  const { GatewaySession } = setup();
  let calls = 0;
  const session = new GatewaySession({ url: 'http://127.0.0.1:3425' }, (_, path) => {
    assert.equal(path, '/v1/magpie/usage/requests?limit=50');
    return { rows: [{ id: ++calls }] };
  });
  const first = session.load('requests');
  assert.equal(first, session.load('requests'));
  assert.equal((await first).value.rows[0].id, 1);
  assert.equal((await session.load('requests')).value.rows[0].id, 2);
  assert.equal((await session.load('requests', 300000)).value.rows[0].id, 2);
});

test('an invalid gateway response preserves the last valid value, while separate profiles and periods do not share it', async () => {
  const { GatewaySession } = setup();
  let valid = true;
  const transport = (_, path) => valid ? { calls: path.endsWith('7d') ? 7 : 1 } : { unexpected: true };
  const first = new GatewaySession({ url: 'https://first.example' }, transport);
  const second = new GatewaySession({ url: 'https://second.example' }, transport);
  await first.load('usage:today');
  await first.load('usage:7d');
  valid = false;
  await assert.rejects(first.load('usage:today'), /未返回用量/);
  assert.equal(first.data('usage:today').calls, 1);
  assert.equal(first.data('usage:7d').calls, 7);
  assert.equal(second.data('usage:today'), undefined);
});

test('async bridge replies are paired by request ID and provide distinct diagnostics', async () => {
  const queued = [];
  const { Bridge, deliver } = setup({ request: (...args) => queued.push(args) });
  const first = Bridge.request('https://first.example', '/', 'example-key');
  const second = Bridge.request('https://second.example', '/', 'Bearer example-key');
  const third = Bridge.request('http://127.0.0.1:3425', '/', '');
  assert.equal(queued.length, 3);
  assert.equal(queued[0][3], 'Bearer example-key');
  assert.equal(queued[1][3], 'Bearer example-key');
  const reply = (i, status, data = '') => deliver({ type: 'magpie-http-result', id: queued[i][0], status, data });
  reply(2, 302);
  reply(1, 200, '{"version":"2"}');
  reply(0, 401);
  assert.equal((await second).version, '2');
  await assert.rejects(first, /鉴权失败 \(HTTP 401\)/);
  await assert.rejects(third, /重定向 \(HTTP 302\)/);
});

test('Magpie timing offsets yield disjoint segments and no estimates when TTFT is missing', () => {
  const { splitTiming } = setup();
  const parts = splitTiming({ total: 6000, sent: 2000, ttft: 3000, own: 100, retried: 500, queued: 200 });
  assert.equal(parts.map(part => part[2]).join(','), '100,700,1200,1000,3000');
  assert.equal(splitTiming({ total: 5000, ttft: 2000 }).map(part => part[2]).join(','), '2000,3000');
  assert.equal(splitTiming({ total: 5000 }).length, 0);
  assert.equal(splitTiming({ total: 1000, ttft: 2000 }).length, 0);
});

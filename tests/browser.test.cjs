// Optional: CHROME_BIN=/path/to/chrome node --test tests/browser.test.cjs
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const assert = require('node:assert/strict');
const test = require('node:test');

const chrome = process.env.CHROME_BIN;
const assets = join(__dirname, '../app/src/main/assets');
const files = new Map([
  ['/', ['index.html', 'text/html']], ['/css/app.css', ['css/app.css', 'text/css']],
  ['/css/routing.css', ['css/routing.css', 'text/css']],
  ['/js/core.js', ['js/core.js', 'application/javascript']], ['/js/app.js', ['js/app.js', 'application/javascript']]
]);

async function waitFor(predicate, description, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await sleep(30);
  }
  throw new Error(`Timed out: ${description}`);
}

const nativeMock = `
  window.fixture = {
    configs: {
      magpie_profiles: JSON.stringify([
        { id: 'a', name: 'Home <b>as text</b>', url: 'http://192.168.1.20:3425', key: 'a-fixture' },
        { id: 'b', name: 'Remote', url: 'https://remote.example', key: 'b-fixture' }
      ]),
      magpie_active_profile_id: 'a', magpie_autorefresh: '0', magpie_redact_email: 'true'
    }, requests: [], toasts: [],
    reply(index, status, data) {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'magpie-http-result', id: this.requests[index].id, status, data: JSON.stringify(data)
      }) }));
    }
  };
  window.AndroidBridge = {
    loadConfig: (key, fallback) => fixture.configs[key] ?? fallback,
    saveConfig: (key, value) => { fixture.configs[key] = value; },
    showToast: message => fixture.toasts.push(message),
    request: (id, url, path, authorization) => fixture.requests.push({ id, url, path, authorization })
  };
`;

test('mobile dashboard: refresh, stale data, routing history, profile isolation and settings', { skip: !chrome }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-chrome-'));
  const server = createServer(async (req, res) => {
    const file = files.get(req.url);
    if (!file) { res.writeHead(404).end(); return; }
    res.writeHead(200, {
      'Content-Type': `${file[1]}; charset=UTF-8`,
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    });
    res.end(await readFile(join(assets, file[0])));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const proc = spawn(chrome, ['--headless', '--no-first-run', '--disable-background-networking', '--no-default-browser-check',
    '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '', launchError;
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exited = new Promise(resolve => {
    proc.once('exit', resolve);
    proc.once('error', err => { launchError = err; resolve(); });
  });
  let socket;
  try {
    const active = await waitFor(() => {
      if (launchError) throw launchError;
      if (proc.exitCode != null || proc.signalCode != null) throw new Error('Chrome exited during startup');
      return readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '');
    }, 'Chrome launch', 20000).catch(err => { throw new Error(`${err.message}\n${stderr}`); });
    const [port] = active.split('\n');
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let count = 0;
    const pending = new Map();
    const errors = [];
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails);
      if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
        if (msg.params.entry.source === 'security' || msg.params.entry.source === 'javascript') errors.push(msg.params.entry.text);
      }
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    const cdp = async (method, params = {}) => {
      const id = ++count;
      const response = new Promise(resolve => pending.set(id, resolve));
      socket.send(JSON.stringify({ id, method, params }));
      const msg = await response;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    };
    const evaluate = async expression => {
      const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result?.value;
    };
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent.trim()`);
    const request = (path, nth = 0, origin = '') => waitFor(() => evaluate(`(() => {
      const matches = fixture.requests.map((r, i) => ({ ...r, i })).filter(r => r.path === ${JSON.stringify(path)} && r.url.includes(${JSON.stringify(origin)}));
      return matches[${nth}] || false;
    })()`), `${path} request (${nth})`);
    const respond = (request, status, payload) => evaluate(`fixture.reply(${request.i}, ${status}, ${JSON.stringify(payload)})`);
    const waitText = (selector, match) => waitFor(async () => match.test(await text(selector)), `${selector} matches ${match}`);
    const quotas = '/v1/magpie/quotas';
    const requests = '/v1/magpie/usage/requests?limit=50';

    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('Page.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: nativeMock });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });

    const first = await request(quotas);
    assert.equal(first.authorization, 'Bearer a-fixture');
    await respond(await request('/'), 200, { version: '0.1.test' });
    await respond(first, 200, { data: [
      { name: 'Starter <b>literal</b>', user: 'developer@example.org', balance: '$4.50', provider: 'demo' },
      { name: 'Euro wallet', balance: '€1.25', provider: 'demo' }, { name: 'Shared', balance: '$4.50', sharedBalance: 'first' }
    ] });
    await waitText('#quotasList', /Starter <b>literal<\/b>/);
    assert.match(await text('#quotasList'), /dev\*\*\*er@example.org/);
    assert.equal(await evaluate('document.querySelectorAll("#quotasList b").length'), 0);
    assert.equal(await text('#statTotalBalance'), '$4.50 · €1.25');
    assert.equal(await text('#magpieVersion'), 'v0.1.test');

    await click('#btnSettings');
    assert.equal(await evaluate('document.querySelector("#cfgAutoRefresh").value'), '0');
    assert.equal(await evaluate('document.querySelector("#cleartextWarning").hidden'), false);
    await click('#btnToggleKeyVisibility');
    assert.equal(await evaluate('document.querySelector("#cfgGatewayKey").type'), 'text');
    assert.equal(await evaluate('window.handleAndroidBack()'), true);
    assert.equal(await evaluate('document.querySelector("#cfgGatewayKey").value'), '');

    await click('#btnRefresh');
    await respond(await request(quotas, 1), 401, {});
    await waitText('#bannerText', /鉴权失败.*401/);
    assert.match(await text('#dataStatus'), /显示上次数据/);
    assert.match(await text('#quotasList'), /Starter/);
    assert.equal(await evaluate('document.querySelector("#statusDot").className'), 'status-dot error');

    await click('[data-tab="routing"]');
    // The primary page renders even while model metadata is still on the wire.
    await respond(await request(requests), 200, { rows: [] });
    await waitText('#topoContainer', /没有经网关转发的请求/);
    assert.equal(await text('#routeStatReroutes'), '—');
    assert.equal(await evaluate('document.querySelector("#routeDetails").hidden'), true);
    const modelList = await request('/v1/models');
    await respond(modelList, 200, { data: [{ id: 'demo/model', display_name: 'Demo catalog', owned_by: 'demo', context_window: 10000 }] });
    await waitFor(() => evaluate('!document.querySelector("#btnRefresh").classList.contains("spinning")'), 'routing refresh completes');
    const row = (id, model) => ({ id, t: '2026-01-01T00:00:00Z', agent: 'Test', provider: 'demo', model,
      in: 100, out: 20, cache_read: 300, cache_write: 100, ms: 6000, sent_ms: 2000, ttft_ms: 3000, own_ms: 100 });
    await click('#btnRefresh');
    await respond(await request(requests, 1), 200, { calls: 3, through: { calls: 2, retried: 0, errors: 0 },
      rows: [{ ...row('direct', 'direct-only'), source: 'direct' }, row('latest', 'model'), row('older', 'earlier')] });
    await respond(await request(quotas, 2), 200, []);
    await respond(await request('/v1/models', 1), 200, { data: [{ id: 'demo/model', display_name: 'Demo catalog', owned_by: 'demo', context_window: 10000 }] });
    await waitText('#decisionSelectorRow', /earlier/);
    await waitFor(() => evaluate('!document.querySelector("#btnRefresh").classList.contains("spinning")'), 'manual routing refresh completes');
    assert.doesNotMatch(await text('#decisionSelectorRow'), /direct-only/);
    assert.equal(await text('#routeStatCalls'), '2');
    assert.match(await text('#contextMainStat'), /520 \/ 10.0k/);
    assert.match(await text('#contextCacheBadge'), /60%/);
    assert.equal(await evaluate('document.querySelector("#timingBarTrack").children.length'), 4);
    assert.equal(await evaluate('document.querySelector(".topo-flow").scrollWidth <= document.querySelector(".topo-flow").clientWidth'), true);
    await click('#btnToggleModelCatalog');
    await waitText('#routingModelsList', /Demo catalog/);
    await evaluate(`document.querySelector('#modelSearchInput').value = 'missing';
      document.querySelector('#modelSearchInput').dispatchEvent(new Event('input'));`);
    await waitText('#routingModelsList', /未匹配/);
    await click('[data-action="select-request"][data-index="1"]');
    await waitText('#decisionBulletsList', /earlier/);

    await click('[data-tab="usage"]');
    const today = await request('/v1/magpie/usage?period=today');
    await click('[data-period="7d"]');
    await respond(await request('/v1/magpie/usage?period=7d'), 200, { calls: 7, input: 100, cache_read: 50, cache_hit_rate: 0.25 });
    await waitText('#metricCalls', /^7$/);
    await respond(today, 200, { calls: 100 });
    await sleep(30);
    assert.equal(await text('#metricCalls'), '7');
    assert.equal(await text('#metricCacheHit'), '25.0%');

    await click('[data-tab="quotas"]');
    const stale = await request(quotas, 3, '192.168.1.20');
    await click('#profileChip');
    await click('#quickProfilesContainer [data-id="b"]');
    assert.doesNotMatch(await text('#quotasList'), /Starter/);
    const remote = await request(quotas, 0, 'remote.example');
    assert.equal(remote.authorization, 'Bearer b-fixture');
    await respond(remote, 200, [{ name: 'Remote wallet' }]);
    await respond(await request('/', 0, 'remote.example'), 200, { version: 'remote' });
    await respond(stale, 200, [{ name: 'Never render old reply' }]);
    await waitText('#quotasList', /Remote wallet/);
    assert.doesNotMatch(await text('#quotasList'), /Never render/);
    assert.equal(await evaluate('fixture.configs.magpie_active_profile_id'), 'b');

    await click('#btnSettings');
    await click('#savedProfilesList [data-action="delete-profile"][data-id="b"]');
    assert.match(await text('#savedProfilesList'), /确认删除/);
    await click('#savedProfilesList [data-action="delete-profile"][data-id="b"]');
    assert.equal(await evaluate('fixture.configs.magpie_active_profile_id'), 'a');
    await respond(await request(quotas, 4, '192.168.1.20'), 200, []);
    await respond(await request('/', 1, '192.168.1.20'), 200, {});
    await waitText('#quotasList', /没有返回配额/);
    assert.equal(await evaluate('localStorage.getItem("magpie_profiles")'), null);
    assert.deepEqual(errors, []);
  } finally {
    socket?.close();
    proc.kill();
    await exited;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

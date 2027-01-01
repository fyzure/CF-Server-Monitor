import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { clearProviderTrafficCache, deleteProviderTraffic } from '../src/utils/providerTraffic.js';
import { PROVIDER_TRAFFIC_MAX_REQUEST_BYTES, PROVIDER_TRAFFIC_STALE_MS } from '../src/utils/config.js';
import { initDatabase } from '../src/database/schema.js';
import { getTrafficLimitSummary } from '../src/frontend/utils/trafficUsage.js';
import { fetchRackNerdUsage, parseEnv, parseInfoResponse, run } from '../scripts/provider-traffic/collect.js';

const GB = 1024 ** 3;
const SECRET = 'report-secret';
const ctx = { waitUntil() {} };

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'provider-traffic-test' }
});
test.after(() => miniflare.dispose());

const db = await miniflare.getD1Database('DB');
const env = { API_SECRET: SECRET, DB: db };
await initDatabase(db);
await db.prepare("INSERT INTO servers (id, name, traffic_limit) VALUES ('rn', 'Racknerd', '6000'), ('other', 'Other', '')").run();
await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('site_options', ?)")
  .bind(JSON.stringify({ is_public: 'true', jwt_secret: 'a'.repeat(64) })).run();
clearAllCaches();

const push = body => worker.fetch(new Request('https://example.com/provider-traffic', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body)
}), env, ctx);

const readServers = async () => {
  clearProviderTrafficCache();
  const response = await worker.fetch(new Request('https://example.com/api/servers'), env, ctx);
  assert.equal(response.status, 200);
  const { servers } = await response.json();
  return Object.fromEntries(servers.map(server => [server.id, server]));
};

const readServer = async id => {
  clearProviderTrafficCache();
  const response = await worker.fetch(new Request(`https://example.com/api/server?id=${id}`), env, ctx);
  assert.equal(response.status, 200);
  return response.json();
};

test('servers API 在还没有推送过（表不存在）时返回 null', async () => {
  const servers = await readServers();
  assert.equal(servers.rn.provider_traffic, null);
  assert.equal((await readServer('rn')).provider_traffic, null);
});

test('deleteProviderTraffic 在表不存在时不报错', async () => {
  await deleteProviderTraffic(db, 'rn');
});

test('推送必须带正确密钥，且校验内容', async () => {
  const item = { id: 'rn', used_bytes: 1, limit_bytes: 2, fetched_at: Date.now() };
  assert.equal((await push({ secret: 'wrong', items: [item] })).status, 401);
  assert.equal((await push({ items: [item] })).status, 401);
  assert.equal((await push('not json')).status, 400);
  assert.equal((await push('null')).status, 401);
  assert.equal((await push('x'.repeat(PROVIDER_TRAFFIC_MAX_REQUEST_BYTES + 1))).status, 413);
  for (const bad of [
    null,
    { ...item, used_bytes: -1 },
    { ...item, used_bytes: '1' },
    { ...item, limit_bytes: 1.5 },
    { ...item, fetched_at: Date.now() + 3600_000 },
    { ...item, id: '' }
  ]) {
    assert.equal((await push({ secret: SECRET, items: [bad] })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await push({ secret: SECRET, items: [] })).status, 400);
});

test('推送后两个读取接口都返回用量，未知服务器被列出且不落库', async () => {
  const fetchedAt = Date.now() - 1000;
  const response = await push({
    secret: SECRET,
    items: [
      { id: 'rn', used_bytes: 800 * GB, limit_bytes: 6000 * GB, fetched_at: fetchedAt },
      { id: 'ghost', used_bytes: 1, limit_bytes: 2, fetched_at: fetchedAt }
    ]
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, saved: 1, unknown: ['ghost'] });

  const expected = { used_bytes: 800 * GB, limit_bytes: 6000 * GB, fetched_at: fetchedAt, stale: false };
  const servers = await readServers();
  assert.deepEqual(servers.rn.provider_traffic, expected);
  assert.equal(servers.other.provider_traffic, null);
  assert.deepEqual((await readServer('rn')).provider_traffic, expected);
  const { count } = await db.prepare('SELECT COUNT(*) AS count FROM provider_traffic').first();
  assert.equal(count, 1);
});

test('较旧的读数不会覆盖较新的读数', async () => {
  const now = Date.now();
  await push({ secret: SECRET, items: [{ id: 'rn', used_bytes: 20, limit_bytes: 100, fetched_at: now }] });
  await push({ secret: SECRET, items: [{ id: 'rn', used_bytes: 10, limit_bytes: 100, fetched_at: now - 5000 }] });
  assert.equal((await readServer('rn')).provider_traffic.used_bytes, 20);
});

test('长时间没有新读数时保留数值并标记过期', async () => {
  await db.prepare('UPDATE provider_traffic SET fetched_at = ?')
    .bind(Date.now() - PROVIDER_TRAFFIC_STALE_MS - 1000).run();
  const { provider_traffic } = await readServer('rn');
  assert.equal(provider_traffic.used_bytes, 20);
  assert.equal(provider_traffic.stale, true);
});

test('deleteProviderTraffic 清掉对应服务器的读数', async () => {
  await deleteProviderTraffic(db, 'rn');
  assert.equal((await readServer('rn')).provider_traffic, null);
});

test('用量条优先用厂商统计，过期或无额度时回退探针', () => {
  const server = { traffic_limit: '1000', net_rx_monthly: 100 * GB, net_tx_monthly: 100 * GB };
  const provider = { used_bytes: 300 * GB, limit_bytes: 600 * GB, fetched_at: 1, stale: false };

  const fresh = getTrafficLimitSummary({ ...server, provider_traffic: provider });
  assert.equal(fresh.source, 'provider');
  assert.equal(fresh.percent, 50);
  for (const fallback of [null, undefined, { ...provider, stale: true }, { ...provider, limit_bytes: 0 }]) {
    const summary = getTrafficLimitSummary({ ...server, provider_traffic: fallback });
    assert.equal(summary.source, 'agent');
    assert.equal(summary.percent, 20);
  }
  assert.equal(getTrafficLimitSummary({ provider_traffic: provider }).source, 'provider');
  assert.equal(getTrafficLimitSummary({ traffic_limit: '', provider_traffic: null }), null);
});

// ---- 采集程序 -------------------------------------------------------------

const config = {
  monitorUrl: 'https://monitor.example.com',
  machines: [
    { name: 'a', serverId: 'id-a', keyVar: 'A_KEY', hashVar: 'A_HASH' },
    { name: 'b', serverId: 'id-b', keyVar: 'B_KEY', hashVar: 'B_HASH' }
  ]
};
const credentials = {
  A_KEY: 'key-aaa', A_HASH: 'hash-aaa', B_KEY: 'key-bbb', B_HASH: 'hash-bbb', CF_MONITOR_SECRET: SECRET
};
const okInfo = JSON.stringify({ status: 'success', hostname: 'x', bw: '6000,1500,4500,25' });

test('parseEnv 支持空值、引号和 CRLF', () => {
  assert.deepEqual(parseEnv('# c\r\nRN_KEY=abc\r\nRN_HASH="d=f"\r\nEMPTY=\r\n'), { RN_KEY: 'abc', RN_HASH: 'd=f', EMPTY: '' });
});

test('parseInfoResponse 支持 JSON 和标签格式，拒绝失败与异常内容', () => {
  const expected = { limit_bytes: 6000, used_bytes: 1500 };
  assert.deepEqual(parseInfoResponse(okInfo), expected);
  assert.deepEqual(parseInfoResponse('<status>success</status><bw>6000,1500,4500,25</bw>'), expected);
  assert.throws(() => parseInfoResponse('{"status":"error","statusmsg":"Invalid key"}'), /Invalid key/);
  assert.throws(() => parseInfoResponse('<html><body>login</body></html>'));
  assert.throws(() => parseInfoResponse('{"status":"success"}'), /流量字段/);
  assert.throws(() => parseInfoResponse('{"status":"success","bw":",,,"}'), /流量字段/);
});

test('采集只发出 action=info，凭据只在正文里', async () => {
  const calls = [];
  await fetchRackNerdUsage({ key: 'key-aaa', hash: 'hash-aaa' }, async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(okInfo);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ctrl.racknerd.com/api/client/command.php');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(Object.fromEntries(calls[0].options.body), {
    key: 'key-aaa', hash: 'hash-aaa', action: 'info', bw: '1', rdtype: 'json'
  });
});

test('一台失败时仍推送另一台，日志和推送内容都不含厂商凭据', async () => {
  const logs = [];
  let pushed = null;
  const failures = await run({
    config,
    env: credentials,
    now: () => 1234,
    log: line => logs.push(line),
    fetchImpl: async (url, options) => {
      if (String(url).startsWith(config.monitorUrl)) {
        pushed = options.body;
        return new Response(JSON.stringify({ success: true, saved: 1, unknown: [] }));
      }
      return options.body.get('key') === 'key-aaa'
        ? new Response(okInfo)
        : new Response('{"status":"error","statusmsg":"bad key-bbb / hash-bbb"}');
    }
  });

  assert.equal(failures, 1);
  assert.deepEqual(JSON.parse(pushed), {
    secret: SECRET,
    items: [{ id: 'id-a', limit_bytes: 6000, used_bytes: 1500, fetched_at: 1234 }]
  });
  const output = logs.join('\n');
  for (const value of Object.values(credentials)) assert.equal(output.includes(value), false);
  assert.match(output, /\[失败\] b：.*\*\*\*/);
});

test('dry-run 只读取，不推送；缺凭据时明确报出变量名', async () => {
  const logs = [];
  const failures = await run({
    config,
    env: { A_KEY: 'key-aaa', A_HASH: 'hash-aaa' },
    dryRun: true,
    log: line => logs.push(line),
    fetchImpl: async url => {
      assert.equal(String(url).startsWith(config.monitorUrl), false);
      return new Response(okInfo);
    }
  });
  assert.equal(failures, 1);
  assert.match(logs.join('\n'), /B_KEY \/ B_HASH/);
});

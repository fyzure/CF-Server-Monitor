import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';

globalThis.WebSocketRequestResponsePair ??= class {};
const { default: worker } = await import('../src/index.js');
const { MetricsBroadcaster } = await import('../src/durable/MetricsBroadcaster.js');
import { clearAllCaches } from '../src/utils/cache.js';
import { attachProviderTraffic, clearProviderTrafficCache, deleteProviderTraffic, getProviderTraffic, saveProviderTraffic } from '../src/utils/providerTraffic.js';
import { PROVIDER_TRAFFIC_STALE_MS } from '../src/utils/config.js';
import { initDatabase } from '../src/database/schema.js';
import { getTrafficLimitSummary, getTrafficStaleText } from '../src/frontend/utils/trafficUsage.js';

const GB = 1024 ** 3;
const ctx = { waitUntil() {} };

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'provider-traffic-test' }
});
test.after(() => miniflare.dispose());

const db = await miniflare.getD1Database('DB');
const env = { API_SECRET: 'report-secret', DB: db };
await initDatabase(db);
await db.prepare("INSERT INTO servers (id, name, traffic_limit) VALUES ('rn', 'Racknerd', '6000'), ('other', 'Other', '')").run();
await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('site_options', ?)")
  .bind(JSON.stringify({ is_public: 'true', jwt_secret: 'a'.repeat(64) })).run();
clearAllCaches();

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

test('servers API 在还没有读取过（表不存在）时返回 null', async () => {
  const servers = await readServers();
  assert.equal(servers.rn.provider_traffic, null);
  assert.equal((await readServer('rn')).provider_traffic, null);
  await deleteProviderTraffic(db, 'rn');
});

test('保存后两个读取接口都返回用量，其他服务器不受影响', async () => {
  const fetchedAt = Date.now() - 1000;
  await saveProviderTraffic(db, [{ id: 'rn', used_bytes: 800 * GB, limit_bytes: 6000 * GB, fetched_at: fetchedAt }]);
  const expected = { used_bytes: 800 * GB, limit_bytes: 6000 * GB, fetched_at: fetchedAt, stale: false, nic_rx_bytes: 0, nic_tx_bytes: 0 };
  const servers = await readServers();
  assert.deepEqual(servers.rn.provider_traffic, expected);
  assert.equal(servers.other.provider_traffic, null);
  assert.deepEqual((await readServer('rn')).provider_traffic, expected);
});

test('较旧的读数不会覆盖较新的读数', async () => {
  const now = Date.now();
  await saveProviderTraffic(db, [{ id: 'rn', used_bytes: 20, limit_bytes: 100, fetched_at: now }]);
  await saveProviderTraffic(db, [{ id: 'rn', used_bytes: 10, limit_bytes: 100, fetched_at: now - 5000 }]);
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

test('接入厂商流量的服务器始终用厂商的用量和上限，过期时标出时间', () => {
  const server = { traffic_limit: '1000', net_rx_monthly: 100 * GB, net_tx_monthly: 100 * GB };
  const now = Date.now();
  const provider = { used_bytes: 300 * GB, limit_bytes: 600 * GB, fetched_at: now - 3 * 3600_000, stale: false };

  for (const stale of [false, true]) {
    const summary = getTrafficLimitSummary({ ...server, provider_traffic: { ...provider, stale } });
    assert.equal(summary.source, 'provider');
    assert.equal(summary.percent, 50);
    assert.equal(getTrafficStaleText(summary, 'en', now), stale ? '⏱ 3 hours ago' : '');
  }
  assert.equal(getTrafficLimitSummary({ ...server, provider_traffic: { ...provider, limit_bytes: 0 } }).percent, 0);
  for (const none of [null, undefined]) {
    const summary = getTrafficLimitSummary({ ...server, provider_traffic: none });
    assert.equal(summary.source, 'agent');
    assert.equal(summary.percent, 20);
    assert.equal(getTrafficStaleText(summary, 'en', now), '');
  }
  assert.equal(getTrafficLimitSummary({ traffic_limit: '', provider_traffic: null }), null);
});

const agentResetDay = async id => {
  clearProviderTrafficCache();
  const response = await worker.fetch(new Request('https://example.com/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Config-Schema': '3' },
    body: JSON.stringify({ id, secret: env.API_SECRET, metrics: { cpu: 1, net_rx_monthly: 5, net_tx_monthly: 6 } })
  }), env, ctx);
  assert.equal(response.status, 200);
  const fromHttp = new URLSearchParams(await response.text()).get('reset_day');
  const broadcaster = new MetricsBroadcaster({ setWebSocketAutoResponse() {}, getWebSockets: () => [] }, env);
  const { config } = await broadcaster._loadAgentConfigDescriptor(id, true);
  assert.equal(String(config.reset_day), fromHttp);
  return config.reset_day;
};

test('接入后探针不再每月重置，停用后恢复原来的重置日；其他服务器不变', async () => {
  await db.prepare('UPDATE servers SET reset_day = 9, history_partition_id = rowid').run();
  clearAllCaches();
  assert.equal(await agentResetDay('rn'), 9);

  await saveProviderTraffic(db, [{ id: 'rn', used_bytes: 3 * GB, limit_bytes: 6 * GB, fetched_at: Date.now() }]);
  assert.equal(await agentResetDay('rn'), 0);
  assert.equal(await agentResetDay('other'), 9);
  const saved = await db.prepare("SELECT reset_day, traffic_limit FROM servers WHERE id = 'rn'").first();
  assert.deepEqual(saved, { reset_day: 9, traffic_limit: '6000' });
  // 第三方主题按 traffic_limit 和 入+出 算额度，得到的应是厂商数字；网卡累计值另给。
  for (const server of [(await readServers()).rn, await readServer('rn')]) {
    assert.deepEqual([server.traffic_limit, server.traffic_calc_type], ['6', 'total']);
    assert.equal(server.net_rx_monthly + server.net_tx_monthly, 3 * GB);
    assert.deepEqual([server.provider_traffic.nic_rx_bytes, server.provider_traffic.nic_tx_bytes], [5, 6]);
    assert.ok(!server.tags);
  }
  const other = (await readServers()).other;
  assert.deepEqual([other.net_rx_monthly, other.net_tx_monthly, other.traffic_limit], [5, 6, '']);

  // 读数过期也仍算接入，不会中途恢复重置。
  await db.prepare('UPDATE provider_traffic SET fetched_at = 1').run();
  assert.equal(await agentResetDay('rn'), 0);
  assert.match((await readServer('rn')).tags, /^⏱ 厂商流量 \d+h$/);

  await deleteProviderTraffic(db, 'rn');
  assert.equal(await agentResetDay('rn'), 9);
  const restored = await readServer('rn');
  assert.deepEqual([restored.traffic_limit, restored.net_rx_monthly, restored.net_tx_monthly], ['6000', 5, 6]);
});

test('无法判断是否接入时抛出异常，不当作未接入', async () => {
  clearProviderTrafficCache();
  const broken = { prepare: () => ({ all: async () => { throw new Error('D1 down'); } }) };
  await assert.rejects(getProviderTraffic(broken, 'rn'), /D1 down/);
  const servers = [{ id: 'rn' }];
  await attachProviderTraffic(broken, servers);
  assert.equal(servers[0].provider_traffic, null);
});

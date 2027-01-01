import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { clearProviderTrafficCache, deleteProviderTraffic, saveProviderTraffic } from '../src/utils/providerTraffic.js';
import { PROVIDER_TRAFFIC_STALE_MS } from '../src/utils/config.js';
import { initDatabase } from '../src/database/schema.js';
import { getTrafficLimitSummary } from '../src/frontend/utils/trafficUsage.js';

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
  const expected = { used_bytes: 800 * GB, limit_bytes: 6000 * GB, fetched_at: fetchedAt, stale: false };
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

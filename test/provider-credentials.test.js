import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { generateToken } from '../src/middleware/auth.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { clearProviderTrafficCache } from '../src/utils/providerTraffic.js';
import { initDatabase } from '../src/database/schema.js';
import { AUTO_LOGIN_INTERVAL_MS, collectProviderTraffic, getProviderTrafficStatus, saveProviderCredentials } from '../src/services/providerTraffic/index.js';
import { ProviderError } from '../src/services/providerTraffic/http.js';
import { parseInfoResponse } from '../src/services/providerTraffic/racknerd.js';
import { CookieJar, fetchRaksmartUsage, isAllowedUrl, LOGIN_URL, loginRaksmart } from '../src/services/providerTraffic/raksmart.js';
import { createVault } from '../src/services/providerTraffic/vault.js';

const GB = 1024 ** 3;
const JWT_SECRET = 'a'.repeat(64);
const ids = {
  rs: '11111111-1111-4111-8111-111111111111',
  qiqi: '22222222-2222-4222-8222-222222222222',
  rn: '33333333-3333-4333-8333-333333333333',
  crm: '44444444-4444-4444-8444-444444444444'
};
const account = { username: 'me@example.com', password: ' p@ss w&rd=1 ' };
const keys = { rn: { key: 'key-aaaaaa', hash: 'hash-aaaaaa' }, crm: { key: 'key-bbbbbb', hash: 'hash-bbbbbb' } };
const SECRETS = [account.username, account.password.trim(), 'key-aaaaaa', 'hash-aaaaaa', 'key-bbbbbb', 'hash-bbbbbb', 'session-secret', 'sso-token-value'];
const json = (value, init) => new Response(JSON.stringify(value), init);
const redirect = (location, cookies = [], status = 302) => {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status, headers });
};

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'provider-credentials-test' }
});
test.after(() => miniflare.dispose());
const db = await miniflare.getD1Database('DB');
const env = { API_SECRET: 'report-secret', PROVIDER_CREDENTIALS_KEY: 'k'.repeat(44), DB: db };
await initDatabase(db);
await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('site_options', ?)")
  .bind(JSON.stringify({ is_public: 'true', jwt_secret: JWT_SECRET })).run();
const token = await generateToken(env, { jwt_secret: JWT_SECRET });

const input = (overrides = {}) => ({
  raksmart: { ...account, machines: [{ server_id: ids.rs, product_id: '111' }, { server_id: ids.qiqi, product_id: '222' }] },
  racknerd: { machines: [{ server_id: ids.rn, ...keys.rn }, { server_id: ids.crm, ...keys.crm }] },
  ...overrides
});

test.beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS provider_vault').run();
  await db.prepare('DROP TABLE IF EXISTS provider_traffic').run();
  await db.prepare('DELETE FROM servers').run();
  await db.batch(Object.entries(ids).map(([name, id]) => db.prepare('INSERT INTO servers (id, name) VALUES (?, ?)').bind(id, name)));
  clearAllCaches();
  clearProviderTrafficCache();
});

// 模拟两家厂商：RAKsmart 登录后经另一个子域名跳转再回到客户中心。
function fakeProviders({ loginResponse } = {}) {
  const site = { calls: [], logins: 0, valid: new Set(), password: account.password };
  site.fetch = async (input, options = {}) => {
    const url = new URL(input);
    site.calls.push({ url, options });
    assert.equal(options.redirect, 'manual');
    assert.match(options.headers['User-Agent'], /^cf-monitor-provider-traffic\//);
    for (const secret of SECRETS.slice(0, 7)) assert.equal(decodeURIComponent(url.href).includes(secret), false);
    if (url.hostname === 'ctrl.racknerd.com') {
      assert.equal(options.body.get('action'), 'info');
      return options.body.get('key') === keys.rn.key
        ? json({ status: 'success', bw: `${6000 * GB},${2 * GB},0,0` })
        : json({ status: 'error', statusmsg: `bad ${options.body.get('key')}` });
    }
    if (url.href === LOGIN_URL) {
      site.logins += 1;
      if (loginResponse) return loginResponse();
      if (options.body.get('username') !== account.username || options.body.get('password') !== site.password) {
        return json({ success: false, message: `Invalid password for ${account.username}` }, { status: 401 });
      }
      const value = `session-secret-${site.logins}`;
      site.valid.add(value);
      return redirect('https://ec.raksmart.com/sso?token=sso-token-value', [
        `WHMCSabc=${value}; path=/; secure; HttpOnly`, 'WHMCSCustomerID=7; path=/; domain=.raksmart.com'
      ]);
    }
    assert.equal(options.body, undefined);
    if (url.hostname === 'ec.raksmart.com') {
      assert.doesNotMatch(options.headers.Cookie, /WHMCSabc/);
      return redirect('https://billing.raksmart.com/whmcs/clientarea.php');
    }
    const session = options.headers.Cookie?.match(/WHMCSabc=([^;]+)/)?.[1];
    if (!site.valid.has(session)) return redirect('/whmcs/index.php?rp=/login');
    if (url.searchParams.get('ac') !== 'traffictotal') return new Response('<html>client area</html>');
    return json({ status: 'success', data: { bwusage: url.searchParams.get('id') === '111' ? 678.05 : 763.71, bwlimit: 1024 } });
  };
  return site;
}

const admin = async (body, { authorized = true, requestEnv = env } = {}) => {
  const pending = [];
  const response = await worker.fetch(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  }), requestEnv, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
  return { status: response.status, body: await response.text() };
};
const assertNoSecrets = output => {
  for (const secret of SECRETS) assert.equal(output.includes(secret), false, secret);
};
const dumpDatabase = async () => {
  const { results } = await db.prepare('SELECT * FROM provider_vault').all();
  return JSON.stringify(results);
};
const isCode = code => error => error instanceof ProviderError && error.code === code;

test('所有操作都要求管理员登录', async () => {
  for (const action of ['provider_traffic_status', 'provider_traffic_save', 'provider_traffic_clear', 'provider_traffic_test']) {
    assert.equal((await admin({ action, provider: 'raksmart', ...input() }, { authorized: false })).status, 401, action);
  }
});

test('保存后任何接口、备份和数据库里都看不到明文', async () => {
  const saved = await admin({ action: 'provider_traffic_save', ...input() });
  assert.equal(saved.status, 200);
  const { status } = JSON.parse(saved.body);
  assert.equal(status.raksmart.filled, true);
  assert.deepEqual(status.racknerd.machines.map(machine => machine.filled), [true, true]);

  await collectProviderTraffic(env, { fetchImpl: fakeProviders().fetch });
  const outputs = [saved.body, await dumpDatabase()];
  for (const action of ['provider_traffic_status', 'get_settings', 'list', 'export_servers']) {
    const result = await admin({ action });
    assert.equal(result.status, 200, action);
    outputs.push(result.body);
  }
  for (const path of ['/api/servers', `/api/server?id=${ids.rs}`, '/api/config']) {
    outputs.push(await (await worker.fetch(new Request(`https://example.com${path}`), env, { waitUntil() {} })).text());
  }
  outputs.forEach(assertNoSecrets);
  assert.equal(outputs.slice(4).some(output => output.includes('secret:raksmart')), false);
});

test('读取四台：单台失败不影响其他，报错里的凭据被隐去', async () => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  assert.deepEqual(await collectProviderTraffic(env, { fetchImpl: site.fetch }), { updated: 3 });
  assert.equal(site.logins, 1);

  clearProviderTrafficCache();
  const response = await worker.fetch(new Request('https://example.com/api/servers'), env, { waitUntil() {} });
  const servers = Object.fromEntries((await response.json()).servers.map(server => [server.id, server.provider_traffic]));
  assert.equal(servers[ids.rs].used_bytes, Math.round(678.05 * GB));
  assert.equal(servers[ids.qiqi].used_bytes, Math.round(763.71 * GB));
  assert.equal(servers[ids.rn].limit_bytes, 6000 * GB);
  assert.equal(servers[ids.crm], null);

  const status = await getProviderTrafficStatus(env);
  assert.equal(status.racknerd.machines[1].result.code, 'apiRejected');
  assert.equal(status.racknerd.machines[1].result.detail, 'bad ***');
  assert.equal(status.running, false);
});

test('会话会复用；失效后在登录间隔内不自动登录，之后只登录一次', async () => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  let time = Date.now();
  const options = { fetchImpl: site.fetch, now: () => time };
  await collectProviderTraffic(env, options);
  time += 1000;
  await collectProviderTraffic(env, options);
  assert.equal(site.logins, 1);

  site.valid.clear();
  time += 1000;
  await collectProviderTraffic(env, options);
  assert.equal(site.logins, 1);
  assert.equal((await getProviderTrafficStatus(env)).raksmart.machines[0].result.code, 'loginTooSoon');

  time += AUTO_LOGIN_INTERVAL_MS;
  await collectProviderTraffic(env, options);
  assert.equal(site.logins, 2);
  assert.ok((await getProviderTrafficStatus(env)).raksmart.machines.every(machine => machine.result.ok));
});

test('登录被拒绝后停用自动登录，手动测试或重新保存才恢复', async () => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  site.password = 'changed';
  let time = Date.now();
  const options = { fetchImpl: site.fetch, now: () => time };
  for (let round = 0; round < 3; round += 1) {
    await collectProviderTraffic(env, options);
    time += 2 * AUTO_LOGIN_INTERVAL_MS;
  }
  assert.equal(site.logins, 1);
  const { raksmart } = await getProviderTrafficStatus(env);
  assert.equal(raksmart.stopped.code, 'loginRejected');
  assert.match(raksmart.stopped.detail, /\*\*\*/);
  assertNoSecrets(JSON.stringify(raksmart));

  await collectProviderTraffic(env, { ...options, manual: true });
  assert.equal(site.logins, 2);
  assert.ok((await getProviderTrafficStatus(env)).raksmart.stopped);

  site.password = account.password;
  await saveProviderCredentials(env, input());
  assert.equal((await getProviderTrafficStatus(env)).raksmart.stopped, null);
  await collectProviderTraffic(env, options);
  assert.equal(site.logins, 3);
  assert.equal((await getProviderTrafficStatus(env)).raksmart.machines[1].result.ok, true);
});

test('并发运行只登录一次，读取期间不能保存', async () => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  const results = await Promise.all([1, 2, 3].map(() => collectProviderTraffic(env, { fetchImpl: site.fetch })));
  assert.equal(results.filter(result => result.busy).length, 2);
  assert.equal(site.logins, 1);

  const vault = createVault(env);
  const lock = await vault.acquireLock(60_000);
  await assert.rejects(saveProviderCredentials(env, input()), isCode('busy'));
  await vault.releaseLock(lock);
  await vault.acquireLock(-1);
  assert.ok(await vault.acquireLock(1000), '过期的锁可以被接管');
});

test('留空保留原凭据；漏填、重复、未知服务器和错误的产品 ID 被拒绝', async () => {
  await saveProviderCredentials(env, input());
  const blank = input();
  blank.raksmart = { username: '', password: '', machines: blank.raksmart.machines };
  blank.racknerd = { machines: blank.racknerd.machines.map(({ server_id }) => ({ server_id, key: '', hash: '' })) };
  await saveProviderCredentials(env, blank);
  const site = fakeProviders();
  assert.equal((await collectProviderTraffic(env, { fetchImpl: site.fetch })).updated, 3);

  const cases = [
    [{ raksmart: { ...account, password: '', machines: [] } }, 'bothRequired'],
    [{ racknerd: { machines: [{ server_id: ids.rn, key: 'x', hash: '' }] } }, 'bothRequired'],
    [{ racknerd: { machines: [{ server_id: ids.rs, ...keys.rn }] } }, 'duplicateServer'],
    [{ racknerd: { machines: [{ server_id: 'ghost', ...keys.rn }] } }, 'invalidInput'],
    [{ raksmart: { ...account, machines: [{ server_id: ids.rs, product_id: '1&ac=reboot' }] } }, 'invalidInput'],
    [{ raksmart: { ...account } }, 'invalidInput']
  ];
  for (const [overrides, code] of cases) {
    await assert.rejects(saveProviderCredentials(env, input(overrides)), isCode(code), code);
  }
});

test('移除机器、清除和删除服务器都会清掉凭据和读数', async () => {
  const names = async () => (await db.prepare("SELECT name FROM provider_vault WHERE name LIKE 'secret:%' ORDER BY name").all()).results.map(row => row.name);
  const readings = async () => (await db.prepare('SELECT COUNT(*) AS count FROM provider_traffic').first()).count;
  await saveProviderCredentials(env, input());
  await collectProviderTraffic(env, { fetchImpl: fakeProviders().fetch });
  assert.equal(await readings(), 3);

  await saveProviderCredentials(env, input({ racknerd: { machines: [{ server_id: ids.crm, ...keys.crm }] } }));
  assert.deepEqual(await names(), [`secret:racknerd:${ids.crm}`, 'secret:raksmart']);
  assert.equal(await readings(), 2);

  assert.equal((await admin({ action: 'provider_traffic_clear', provider: 'raksmart' })).status, 200);
  assert.deepEqual(await names(), [`secret:racknerd:${ids.crm}`]);
  assert.equal(await readings(), 0);
  assert.equal((await getProviderTrafficStatus(env)).raksmart.machines.length, 2);

  assert.equal((await admin({ action: 'delete', id: ids.crm })).status, 200);
  assert.deepEqual(await names(), []);
  assert.equal((await getProviderTrafficStatus(env)).racknerd.machines.length, 0);
  assert.equal((await admin({ action: 'provider_traffic_clear', provider: 'x' })).status, 400);
});

test('没有加密密钥时不能保存；密钥更换后提示重新填写', async () => {
  for (const PROVIDER_CREDENTIALS_KEY of [undefined, '', 'short']) {
    const result = await admin({ action: 'provider_traffic_save', ...input() }, { requestEnv: { ...env, PROVIDER_CREDENTIALS_KEY } });
    assert.equal(result.status, 400);
    assert.match(result.body, /providerErr_keyMissing/);
  }
  assert.deepEqual(await collectProviderTraffic({ ...env, PROVIDER_CREDENTIALS_KEY: '' }), { skipped: true });

  await saveProviderCredentials(env, input());
  const changed = { ...env, PROVIDER_CREDENTIALS_KEY: 'z'.repeat(44) };
  const site = fakeProviders();
  assert.deepEqual(await collectProviderTraffic(changed, { fetchImpl: site.fetch }), { updated: 0 });
  assert.equal(site.calls.length, 0);
  const status = await getProviderTrafficStatus(changed);
  for (const machine of [...status.raksmart.machines, ...status.racknerd.machines]) assert.equal(machine.result.code, 'keyChanged');
});

test('密文不能挪到另一行使用', async () => {
  await saveProviderCredentials(env, input());
  const vault = createVault(env);
  await vault.setRaw(`secret:racknerd:${ids.rn}`, await vault.getRaw(`secret:racknerd:${ids.crm}`));
  await assert.rejects(vault.getSecret(`secret:racknerd:${ids.rn}`), isCode('keyChanged'));
});

test('手动测试走后台执行，使用全局 fetch', async t => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  t.mock.method(globalThis, 'fetch', site.fetch);
  assert.equal((await admin({ action: 'provider_traffic_test' })).status, 200);
  assert.equal(JSON.parse((await admin({ action: 'provider_traffic_status' })).body).status.raksmart.machines[0].result.ok, true);
});

test('定时任务只在每小时第 7 分钟读取', async t => {
  await saveProviderCredentials(env, input());
  const site = fakeProviders();
  t.mock.method(globalThis, 'fetch', site.fetch);
  for (const [time, expected] of [['2027-01-05T10:06:00Z', 0], ['2027-01-05T10:22:00Z', 0], ['2027-01-05T11:07:00Z', 1]]) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) });
    const pending = [];
    await worker.scheduled({ cron: '*/1 * * * *' }, env, { waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
    t.mock.timers.reset();
    assert.equal(site.logins, expected, time);
  }
});

test('RAKsmart 登录：异常情况都停下、不重试、不把密码发到别处', async () => {
  const cases = [
    [() => json({ success: false, message: 'Captcha required' }), 'verificationRequired'],
    [() => redirect('/whmcs/index.php?rp=/login/challenge'), 'verificationRequired'],
    [() => redirect('https://www.raksmart.com/login/index.html?error=Login+Failed'), 'loginRejected'],
    [() => redirect('https://example.com/steal'), 'badRedirect'],
    [() => redirect('http://billing.raksmart.com/'), 'badRedirect'],
    [() => redirect('https://ec.raksmart.com/', [], 307), 'badRedirect'],
    [() => new Response('blocked', { status: 403 }), 'refused'],
    [() => new Response('<html>Just a page</html>'), 'loginNotEffective']
  ];
  for (const [loginResponse, code] of cases) {
    const site = fakeProviders({ loginResponse });
    await assert.rejects(loginRaksmart(account, '111', site.fetch), error => {
      assert.equal(error.code, code);
      assert.equal(error.stop, true);
      return true;
    });
    assert.equal(site.logins, 1);
    assert.equal(site.calls.some(call => call.url.hostname === 'example.com' || call.url.protocol !== 'https:'), false);
  }
  const jsonLogin = fakeProviders();
  const { usage } = await loginRaksmart(account, '111', async (url, options) => {
    if (url !== LOGIN_URL) return jsonLogin.fetch(url, options);
    jsonLogin.valid.add('session-secret-json');
    return json({ success: true, data: { redirect_url: '/whmcs/clientarea.php' } },
      { headers: { 'set-cookie': 'WHMCSabc=session-secret-json; path=/' } });
  });
  assert.equal(usage.limit_bytes, 1024 * GB);
});

test('解析与会话：异常内容不当成流量', async () => {
  for (const data of [{ bwusage: null, bwlimit: 1024 }, { bwusage: '', bwlimit: 1 }, { bwusage: -1, bwlimit: 1 }, {}]) {
    await assert.rejects(fetchRaksmartUsage(new CookieJar(), '1', async () => json({ status: 'success', data })), isCode('unexpectedResponse'));
  }
  await assert.rejects(fetchRaksmartUsage(new CookieJar(), '1', async () => new Response('<html>')), isCode('sessionExpired'));
  await assert.rejects(fetchRaksmartUsage(new CookieJar(), '1', async () => { throw new Error('https://secret'); }), isCode('network'));
  assert.deepEqual(parseInfoResponse('<status>success</status><bw>6000,1500,4500,25</bw>'), { limit_bytes: 6000, used_bytes: 1500 });
  assert.throws(() => parseInfoResponse('{"status":"success","bw":",,,"}'), isCode('unexpectedResponse'));
  assert.throws(() => parseInfoResponse('<html>login</html>'), isCode('unexpectedResponse'));

  for (const url of ['http://billing.raksmart.com/', 'https://evilraksmart.com/', 'https://raksmart.com.evil.com/', 'https://u@billing.raksmart.com/']) {
    assert.equal(isAllowedUrl(new URL(url)), false, url);
  }
  const jar = new CookieJar();
  const billing = new URL('https://billing.raksmart.com/whmcs/x.php');
  jar.store(billing, ['a=1; path=/', 'b=2; Domain=.raksmart.com; path=/', 'c=3; path=/whmcs', 'd=4; domain=example.com']);
  assert.equal(jar.header(billing), 'a=1; b=2; c=3');
  assert.equal(jar.header(new URL('https://www.raksmart.com/')), 'b=2');
  jar.store(billing, ['a=; expires=Thu, 01-Jan-1970 00:00:01 GMT; path=/']);
  assert.equal(jar.header(billing), 'b=2; c=3');
});

test('开始或停止使用厂商流量时通知对应的探针，平时读取不通知', async () => {
  const notified = [];
  const requestEnv = {
    ...env,
    METRICS_BROADCASTER: {
      idFromName: name => name,
      get: () => ({ fetch: async (_url, options) => { notified.push(JSON.parse(options.body).serverId); return new Response('{}'); } })
    }
  };
  const taken = () => notified.splice(0).sort();
  const { fetch: fetchImpl } = fakeProviders();
  await saveProviderCredentials(requestEnv, input());
  assert.deepEqual(taken(), []);
  await collectProviderTraffic(requestEnv, { fetchImpl });
  assert.deepEqual(taken(), [ids.rs, ids.qiqi, ids.rn]);
  await collectProviderTraffic(requestEnv, { fetchImpl });
  assert.deepEqual(taken(), []);

  const list = JSON.parse((await admin({ action: 'list' })).body).servers;
  assert.equal(list.find(server => server.id === ids.rs).provider_traffic.limit_bytes, 1024 * GB);
  assert.equal(list.find(server => server.id === ids.crm).provider_traffic, null);

  await admin({ action: 'provider_traffic_clear', provider: 'raksmart' }, { requestEnv });
  assert.deepEqual(taken(), [ids.rs, ids.qiqi]);
});

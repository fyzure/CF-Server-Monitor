import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { run } from '../scripts/provider-traffic/collect.js';
import { ask, signIn } from '../scripts/provider-traffic/raksmart-login.js';
import {
  AUTO_LOGIN_INTERVAL_MS, CookieJar, LOGIN_URL, LoginStoppedError, SessionExpiredError,
  collectRaksmart, createStore, describeUrl, fetchUsage, isAllowedUrl, login
} from '../scripts/provider-traffic/raksmart.js';

const GB = 1024 ** 3;
const credentials = { username: 'me@example.com', password: 'p@ss w&rd=1' };
const machines = [
  { name: 'raksmart', serverId: 'id-rs', productId: '111' },
  { name: 'qiqi', serverId: 'id-qq', productId: '222' }
];
const json = (value, init) => new Response(JSON.stringify(value), init);
const redirect = (location, cookies = []) => {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
};

// 模拟 RAKsmart：登录后经另一个子域名跳转，再回到客户中心。
function fakeSite({ loginResponse, sessionValue = 'session-secret-1' } = {}) {
  const site = { calls: [], logins: 0, valid: new Set() };
  site.fetch = async (input, options) => {
    const url = new URL(input);
    site.calls.push({ url, options });
    assert.equal(options.redirect, 'manual');
    if (url.href === LOGIN_URL) {
      site.logins += 1;
      if (loginResponse) return loginResponse();
      const ok = options.body.get('username') === credentials.username && options.body.get('password') === credentials.password;
      if (!ok) return json({ success: false, message: 'Invalid email or password.' }, { status: 401 });
      const value = `${sessionValue}-${site.logins}`;
      site.valid.add(value);
      return redirect('https://ec.raksmart.com/sso?token=sso-token-value', [
        `WHMCSabc=${value}; path=/; secure; HttpOnly`, 'WHMCSCustomerID=778899; path=/; domain=.raksmart.com'
      ]);
    }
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

async function withStore(callback) {
  const dir = await mkdtemp(path.join(tmpdir(), 'raksmart-'));
  try {
    await callback(createStore(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const assertNoSecrets = output => {
  for (const secret of [credentials.username, credentials.password, 'session-secret', 'sso-token-value', '778899']) {
    assert.equal(output.includes(secret), false, secret);
  }
};

test('只允许 https 的 raksmart.com 及其子域名', () => {
  for (const url of ['https://raksmart.com/', 'https://billing.raksmart.com/a']) assert.equal(isAllowedUrl(new URL(url)), true);
  for (const url of [
    'http://billing.raksmart.com/', 'https://evilraksmart.com/', 'https://raksmart.com.evil.com/',
    'https://u@billing.raksmart.com/', 'https://billing.raksmart.com:8443/'
  ]) assert.equal(isAllowedUrl(new URL(url)), false, url);
});

test('CookieJar 按域名和路径发送，能删除，忽略外域 cookie', () => {
  const jar = new CookieJar();
  const billing = new URL('https://billing.raksmart.com/whmcs/x.php');
  jar.store(billing, ['a=1; path=/; HttpOnly', 'b=2; Domain=.raksmart.com; path=/', 'c=3; path=/whmcs', 'd=4; domain=example.com', 'e=5; Max-Age=60']);
  assert.equal(jar.header(billing), 'a=1; b=2; c=3; e=5');
  assert.equal(jar.header(new URL('https://www.raksmart.com/')), 'b=2');
  assert.equal(jar.header(new URL('https://billing.raksmart.com/whmcsx')), 'a=1; b=2; e=5');
  jar.store(billing, ['b=x; domain=.raksmart.com; path=/; Max-Age=0', 'a=; expires=Thu, 01-Jan-1970 00:00:01 GMT; path=/']);
  assert.equal(jar.header(billing), 'c=3; e=5');
});

test('describeUrl 不带查询参数和长令牌', () => {
  assert.equal(describeUrl(new URL(`https://ec.raksmart.com/sso/${'a'.repeat(40)}?token=x`)), 'ec.raksmart.com/sso/…');
});

test('登录：密码只在正文里出现一次，用如实的客户端名，跟随跳转后能读流量', async () => {
  const site = fakeSite();
  const traces = [];
  const { usage } = await login(credentials, '111', { fetchImpl: site.fetch, trace: line => traces.push(line) });
  assert.deepEqual(usage, { used_bytes: Math.round(678.05 * GB), limit_bytes: 1024 * GB });
  assert.equal(site.logins, 1);
  for (const { url, options } of site.calls) {
    assert.match(options.headers['User-Agent'], /^cf-monitor-provider-traffic\//);
    assertNoSecrets(url.href.replace('sso-token-value', ''));
    if (url.href !== LOGIN_URL) assert.equal(options.body, undefined);
  }
  assertNoSecrets(traces.join('\n'));
});

test('登录：JSON 成功响应也可以，只输出字段名', async () => {
  const site = fakeSite();
  const traces = [];
  const fetchImpl = async (url, options) => {
    if (new URL(url).href !== LOGIN_URL) return site.fetch(url, options);
    site.valid.add('session-secret-json');
    return json({ success: true, data: { redirect_url: '/whmcs/clientarea.php', token: 'sso-token-value' } },
      { headers: { 'set-cookie': 'WHMCSabc=session-secret-json; path=/' } });
  };
  await login(credentials, '111', { fetchImpl, trace: line => traces.push(line) });
  assert.match(traces.join('\n'), /登录返回字段：.*token/);
  assertNoSecrets(traces.join('\n'));
});

test('登录：密码错误、验证码、拒绝访问、外域跳转、转发正文都停下且不重试', async () => {
  const cases = [
    [() => json({ success: false, message: 'Invalid email or password.' }, { status: 401 }), /登录被拒绝：Invalid email/],
    [() => json({ success: false, message: 'Captcha required' }), /额外验证/],
    [() => redirect('/whmcs/index.php?rp=/login/challenge'), /额外验证/],
    [() => redirect('https://www.raksmart.com/login/index.html?error=Login+Failed'), /登录被拒绝：Login Failed/],
    [() => redirect('https://example.com/steal'), /不在允许范围/],
    [() => new Response(null, { status: 307, headers: { location: 'https://ec.raksmart.com/' } }), /已停止/],
    [() => new Response('blocked', { status: 403 }), /拒绝了脚本的访问/],
    [() => new Response('<html>Just a page</html>'), /仍未登录/]
  ];
  for (const [loginResponse, pattern] of cases) {
    const site = fakeSite({ loginResponse });
    await assert.rejects(login(credentials, '111', { fetchImpl: site.fetch }), error => {
      assert.ok(error instanceof LoginStoppedError, error.message);
      assert.match(error.message, pattern);
      return true;
    });
    assert.equal(site.logins, 1);
    assert.equal(site.calls.some(call => call.url.hostname === 'example.com'), false);
  }
});

test('fetchUsage 识别会话失效和异常字段，不跟随注销跳转', async () => {
  const site = fakeSite();
  await assert.rejects(fetchUsage(new CookieJar(), '111', site.fetch), SessionExpiredError);
  assert.equal(site.calls.length, 1);
  await assert.rejects(fetchUsage(new CookieJar(), '111', async () => new Response('<html>login</html>')), SessionExpiredError);
  for (const data of [{ bwusage: null, bwlimit: 1024 }, { bwusage: '', bwlimit: 1024 }, { bwusage: -1, bwlimit: 1 }, {}]) {
    await assert.rejects(fetchUsage(new CookieJar(), '111', async () => json({ status: 'success', data })), /流量字段/);
  }
  await assert.rejects(fetchUsage(new CookieJar(), '1&ac=reboot', site.fetch), /数字/);
});

test('首次登录：成功才保存，文件权限 600，输出不含秘密', async () => {
  await withStore(async (store, dir) => {
    const logs = [];
    const log = line => logs.push(line);
    const bad = { username: credentials.username, password: 'wrong-password' };
    await assert.rejects(signIn({ machines, store, credentials: bad, fetchImpl: fakeSite().fetch, log }), /没有保存/);
    assert.deepEqual(await readdir(dir), []);

    const site = fakeSite();
    assert.equal(await signIn({ machines, store, credentials, fetchImpl: site.fetch, log }), 0);
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ['raksmart-login.json', 'raksmart-session.json']);
    for (const file of files) assert.equal((await stat(path.join(dir, file))).mode & 0o777, 0o600);
    assert.equal((await readFile(path.join(dir, files[1]), 'utf8')).includes(credentials.password), false);
    const output = logs.join('\n');
    assert.match(output, /raksmart：已用 678\.05 GB \/ 额度 1024\.00 GB/);
    assert.match(output, /qiqi：已用 763\.71 GB/);
    assertNoSecrets(output);

    await store.clear();
    assert.deepEqual(await readdir(dir), []);
  });
});

test('定时读取：复用会话；失效后只登录一次；一小时内不再登录', async () => {
  await withStore(async store => {
    const site = fakeSite();
    let time = 10 * AUTO_LOGIN_INTERVAL_MS;
    const options = { fetchImpl: site.fetch, now: () => time };
    await signIn({ machines, store, credentials, fetchImpl: site.fetch, log() {}, now: () => time });
    assert.equal(site.logins, 1);

    const first = await collectRaksmart(machines, store, options);
    assert.deepEqual(first.map(result => result.usage.limit_bytes), [1024 * GB, 1024 * GB]);
    assert.equal(site.logins, 1);

    site.valid.clear();
    const tooSoon = await collectRaksmart(machines, store, options);
    assert.ok(tooSoon.every(result => /不到 1 小时/.test(result.error)));
    assert.equal(site.logins, 1);

    time += AUTO_LOGIN_INTERVAL_MS;
    const again = await collectRaksmart(machines, store, options);
    assert.ok(again.every(result => result.usage));
    assert.equal(site.logins, 2);
    await collectRaksmart(machines, store, options);
    assert.equal(site.logins, 2);
  });
});

test('定时读取：自动登录被拒绝后停用，重新手动登录才恢复', async () => {
  await withStore(async store => {
    await store.writeCredentials({ ...credentials, password: 'old-password' });
    const site = fakeSite();
    for (let round = 0; round < 3; round += 1) {
      const results = await collectRaksmart(machines, store, { fetchImpl: site.fetch });
      assert.equal(results.length, 2);
      for (const { error } of results) assert.match(error, /登录被拒绝.*重新登录/);
      assert.equal(JSON.stringify(results).includes('old-password'), false);
    }
    assert.equal(site.logins, 1);
    await signIn({ machines, store, credentials, fetchImpl: site.fetch, log() {} });
    assert.ok((await collectRaksmart(machines, store, { fetchImpl: site.fetch })).every(result => result.usage));
  });
});

test('没有登录过、权限过宽或文件损坏时给出明确提示，不带出内容', async () => {
  await withStore(async (store, dir) => {
    const fetchImpl = () => assert.fail('不应访问网络');
    assert.match((await collectRaksmart(machines, store, { fetchImpl }))[0].error, /raksmart-login\.js/);
    const file = path.join(dir, 'raksmart-login.json');
    await writeFile(file, '{"password":oops-secret', { mode: 0o600 });
    const broken = (await collectRaksmart(machines, store, { fetchImpl }))[0].error;
    assert.match(broken, /内容损坏/);
    assert.equal(broken.includes('oops-secret'), false);
    await rm(file);
    await writeFile(file, JSON.stringify(credentials), { mode: 0o644 });
    assert.match((await collectRaksmart(machines, store, { fetchImpl }))[0].error, /权限过宽/);
  });
});

test('collect.js 把 RAKsmart 读数一起推送，内容只有用量', async () => {
  await withStore(async store => {
    const site = fakeSite();
    await signIn({ machines, store, credentials, fetchImpl: site.fetch, log() {} });
    const logs = [];
    let pushed;
    const failures = await run({
      config: { monitorUrl: 'https://monitor.example.com', raksmart: machines },
      env: { CF_MONITOR_SECRET: 'report-secret' },
      raksmartStore: store,
      now: () => 1234,
      log: line => logs.push(line),
      fetchImpl: async (url, options) => {
        if (new URL(url).hostname !== 'monitor.example.com') return site.fetch(url, options);
        pushed = options.body;
        return json({ success: true, saved: 2, unknown: [] });
      }
    });
    assert.equal(failures, 0);
    assert.deepEqual(JSON.parse(pushed), {
      secret: 'report-secret',
      items: [
        { id: 'id-rs', limit_bytes: 1024 * GB, used_bytes: Math.round(678.05 * GB), fetched_at: 1234 },
        { id: 'id-qq', limit_bytes: 1024 * GB, used_bytes: Math.round(763.71 * GB), fetched_at: 1234 }
      ]
    });
    assertNoSecrets(pushed + logs.join('\n'));
  });
});

test('终端输入：密码不回显，支持退格和粘贴，Ctrl+C 取消', async () => {
  const terminal = () => Object.assign(new EventEmitter(), {
    raw: null, setRawMode(value) { this.raw = value; }, setEncoding() {}, resume() {}, pause() {}
  });
  const output = { text: '', write(text) { this.text += text; } };
  const input = terminal();
  const hidden = ask('密码：', { hidden: true, input, output });
  input.emit('data', '\x1b[200~secretX\x1b[201~');
  input.emit('data', '\x7f!');
  input.emit('data', '\r');
  assert.equal(await hidden, 'secret!');
  assert.equal(output.text, '密码：\n');
  assert.equal(input.raw, false);
  const cancelled = ask('密码：', { hidden: true, input, output });
  input.emit('data', '\x03');
  await assert.rejects(cancelled, /已取消/);
});

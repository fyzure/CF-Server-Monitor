/**
 * RAKsmart 流量读取：官方 API 没有流量字段，只能用客户中心的登录会话读取。
 *
 * 安全约束：
 * - 账号密码能打开整个 RAKsmart 账户，只在登录请求的正文里出现，不进 URL、命令行参数、日志或仓库；
 * - 除了登录，只请求 ac=traffictotal（只读），不提供任何可配置的动作；
 * - 会话和密码只发给 https 的 raksmart.com 及其子域名；
 * - 登录被拒绝、需要验证码或验证步骤时立即停下，直到用户重新手动登录，避免反复重试锁住账户；
 * - 使用如实的 User-Agent，不冒充浏览器。
 */

import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const LOGIN_URL = 'https://billing.raksmart.com/whmcs/medusa-login.php';
const USAGE_URL = 'https://billing.raksmart.com/whmcs/clientarea.php';
const USER_AGENT = 'cf-monitor-provider-traffic/1.0';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 8;
const GIB = 1024 ** 3;
// 会话异常频繁失效时，也不会每 15 分钟登录一次。
export const AUTO_LOGIN_INTERVAL_MS = 60 * 60_000;

const CREDENTIALS_FILE = 'raksmart-login.json';
const SESSION_FILE = 'raksmart-session.json';

// 会话失效：可以用保存的账号密码重新登录。
export class SessionExpiredError extends Error {}
// 登录没有成功且不应自动重试：需要用户处理。
export class LoginStoppedError extends Error {}

export function isAllowedUrl(url) {
  return url.protocol === 'https:' && url.port === '' && !url.username
    && (url.hostname === 'raksmart.com' || url.hostname.endsWith('.raksmart.com'));
}

// 只用于输出：去掉查询参数，并隐藏路径里可能是令牌的长片段。
export function describeUrl(url) {
  const pathname = url.pathname.split('/').map(part => (part.length > 24 ? '…' : part)).join('/');
  return `${url.hostname}${pathname}`;
}

export class CookieJar {
  constructor(cookies = []) {
    this.cookies = cookies.filter(cookie => cookie?.name && typeof cookie.value === 'string' && cookie.domain);
  }

  store(url, headers, now = Date.now()) {
    for (const line of headers) {
      const [pair, ...attributes] = line.split(';').map(part => part.trim());
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const cookie = {
        name: pair.slice(0, separator), value: pair.slice(separator + 1),
        domain: url.hostname, hostOnly: true, path: '/', expires: null
      };
      let maxAge = null;
      for (const attribute of attributes) {
        const index = attribute.indexOf('=');
        const key = (index < 0 ? attribute : attribute.slice(0, index)).toLowerCase();
        const value = index < 0 ? '' : attribute.slice(index + 1);
        if (key === 'domain' && value) {
          cookie.domain = value.replace(/^\./, '').toLowerCase();
          cookie.hostOnly = false;
        } else if (key === 'path' && value.startsWith('/')) cookie.path = value;
        else if (key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
        else if (key === 'expires' && Number.isFinite(Date.parse(value))) cookie.expires = Date.parse(value);
      }
      if (maxAge !== null) cookie.expires = now + maxAge * 1000;
      const domainOk = cookie.domain === url.hostname || url.hostname.endsWith(`.${cookie.domain}`);
      if (!domainOk || !(cookie.domain === 'raksmart.com' || cookie.domain.endsWith('.raksmart.com'))) continue;
      this.cookies = this.cookies.filter(item => !(
        item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path
      ));
      if (cookie.expires === null || cookie.expires > now) this.cookies.push(cookie);
    }
  }

  header(url, now = Date.now()) {
    return this.cookies
      .filter(cookie => (cookie.expires === null || cookie.expires > now)
        && (cookie.hostOnly ? url.hostname === cookie.domain
          : url.hostname === cookie.domain || url.hostname.endsWith(`.${cookie.domain}`))
        && (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.replace(/\/?$/, '/'))))
      .map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
  }

  get secrets() {
    return this.cookies.map(cookie => cookie.value).filter(value => value.length >= 6);
  }
}

async function request(jar, url, { body, fetchImpl = fetch } = {}) {
  if (!isAllowedUrl(url)) throw new LoginStoppedError(`网站要求跳转到 ${url.hostname}，不在允许范围内，已停止`);
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json, text/html;q=0.9, */*;q=0.8' };
  const cookie = jar.header(url);
  if (cookie) headers.Cookie = cookie;
  const response = await fetchImpl(url, {
    method: body ? 'POST' : 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  jar.store(url, response.headers.getSetCookie());
  return response;
}

const isRedirect = response => [301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location');

function parseJson(text) {
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  }
}

function cleanMessage(value) {
  return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

// 403 / 429 是网站在拒绝程序访问，不换身份重试。
function assertNotRefused(response) {
  if (response.status === 403 || response.status === 429) {
    throw new LoginStoppedError(`RAKsmart 拒绝了脚本的访问（HTTP ${response.status}）`);
  }
  if (response.status >= 500) throw new Error(`RAKsmart 返回 HTTP ${response.status}，稍后再试`);
}

const VERIFICATION_PATTERN = /captcha|two-?factor|2fa|\botp\b|verif|challenge|验证码|两步|二次验证/i;

export async function fetchUsage(jar, productId, fetchImpl = fetch) {
  if (!/^\d+$/.test(String(productId))) throw new Error('产品 ID 必须是数字');
  const url = new URL(USAGE_URL);
  url.search = new URLSearchParams({ action: 'productdetails', id: productId, ac: 'traffictotal', request_time: Date.now() });
  const response = await request(jar, url, { fetchImpl });
  // 未登录时网站会一路跳到注销地址再到登录页，这里不跟随。
  if (isRedirect(response) || response.status === 401) throw new SessionExpiredError('登录已失效');
  assertNotRefused(response);
  const data = parseJson(await response.text());
  if (!data) throw new SessionExpiredError('返回的不是流量数据，登录可能已失效');
  const used = data.data?.bwusage;
  const limit = data.data?.bwlimit;
  const isAmount = value => (typeof value === 'number' || /^\d+(\.\d+)?$/.test(value ?? '')) && Number(value) >= 0;
  if (!response.ok || data.status !== 'success' || !isAmount(used) || !isAmount(limit)) {
    throw new Error('RAKsmart 没有返回可用的流量字段');
  }
  return { limit_bytes: Math.round(Number(limit) * GIB), used_bytes: Math.round(Number(used) * GIB) };
}

/**
 * 登录一次并返回新会话。只提交一次密码，绝不重试。
 * probeProductId 用来确认登录真的生效。
 */
export async function login({ username, password }, probeProductId, { fetchImpl = fetch, trace = () => {} } = {}) {
  const jar = new CookieJar();
  let url = new URL(LOGIN_URL);
  let response = await request(jar, url, { body: new URLSearchParams({ username, password }), fetchImpl });
  trace(`登录请求：HTTP ${response.status}`);
  assertNotRefused(response);

  for (let hop = 0; ; hop += 1) {
    let next = null;
    if (isRedirect(response)) {
      if (response.status >= 307 && hop === 0) throw new LoginStoppedError('网站要求把密码转发到另一个地址，已停止');
      next = new URL(response.headers.get('location'), url);
    } else {
      const data = parseJson(await response.text());
      if (data && (data.success === false || data.status === 'error')) {
        const message = cleanMessage(data.message || data.error);
        if (VERIFICATION_PATTERN.test(message)) throw new LoginStoppedError(`网站要求额外验证：${message}`);
        throw new LoginStoppedError(`登录被拒绝：${message || `HTTP ${response.status}`}`);
      }
      if (data) {
        // 只输出字段名，便于在格式与预期不同时排查，不含任何值。
        trace(`登录返回字段：${Object.keys({ ...data, ...data.data }).filter(key => /^[a-z_]{1,30}$/i.test(key)).join(', ')}`);
        const target = [data.redirect, data.redirect_url, data.url, data.data?.redirect, data.data?.redirect_url, data.data?.url]
          .find(value => typeof value === 'string' && value);
        if (target) next = new URL(target, url);
      }
    }
    if (!next) break;
    if (hop >= MAX_REDIRECTS) throw new LoginStoppedError('登录后跳转次数过多，已停止');
    const siteError = next.searchParams.get('error');
    trace(`跳转到 ${describeUrl(next)}`);
    if (siteError) throw new LoginStoppedError(`登录被拒绝：${cleanMessage(siteError)}`);
    if (VERIFICATION_PATTERN.test(`${next.pathname} ${next.searchParams.get('rp') || ''}`)) throw new LoginStoppedError('网站要求额外验证');
    url = next;
    response = await request(jar, url, { fetchImpl });
    assertNotRefused(response);
  }

  try {
    return { jar, usage: await fetchUsage(jar, probeProductId, fetchImpl) };
  } catch (e) {
    if (e instanceof SessionExpiredError) throw new LoginStoppedError('提交后仍未登录，可能是密码不对或网站要求额外验证');
    throw e;
  }
}

// ---- 本机文件（目录 700，文件 600）-----------------------------------------

async function readPrivateJson(file) {
  try {
    const { mode } = await stat(file);
    if (mode & 0o077) throw new Error(`${path.basename(file)} 的权限过宽，请先执行 chmod 600`);
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    // JSON.parse 的报错会带出文件内容，不能直接输出。
    if (e instanceof SyntaxError) throw new Error(`${path.basename(file)} 内容损坏，请重新登录`);
    throw e;
  }
}

async function writePrivateJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (e) {
    await rm(temporary, { force: true });
    throw e;
  }
}

export function createStore(dir) {
  const credentials = path.join(dir, CREDENTIALS_FILE);
  const session = path.join(dir, SESSION_FILE);
  return {
    readCredentials: () => readPrivateJson(credentials),
    writeCredentials: value => writePrivateJson(credentials, value),
    readSession: () => readPrivateJson(session),
    writeSession: value => writePrivateJson(session, value),
    clear: async () => { await rm(credentials, { force: true }); await rm(session, { force: true }); }
  };
}

/**
 * 读取全部 RAKsmart 机器：先用保存的会话，失效时最多重新登录一次。
 * 返回 [{ machine, usage } | { machine, error }]，错误信息不含凭据。
 */
export async function collectRaksmart(machines, store, { fetchImpl = fetch, log = () => {}, now = Date.now } = {}) {
  const secrets = [];
  const scrub = error => secrets.filter(Boolean)
    .reduce((text, secret) => text.split(secret).join('***'), String(error?.message || error));
  const failAll = error => machines.map(machine => ({ machine, error: scrub(error) }));

  try {
    const credentials = await store.readCredentials();
    if (!credentials?.username || !credentials?.password) {
      return failAll('还没有登录 RAKsmart，请先运行 node raksmart-login.js');
    }
    secrets.push(credentials.password, credentials.username);
    const state = await store.readSession() || {};
    if (state.stopped) return failAll(`${state.stopped}。自动登录已停用，请运行 node raksmart-login.js 重新登录`);

    let jar = new CookieJar(state.cookies || []);
    let lastLoginAt = Number(state.lastLoginAt) || 0;
    const results = [];
    let relogged = false;
    for (const machine of machines) {
      try {
        let usage;
        try {
          usage = await fetchUsage(jar, machine.productId, fetchImpl);
        } catch (e) {
          if (!(e instanceof SessionExpiredError) || relogged) throw e;
          if (now() - lastLoginAt < AUTO_LOGIN_INTERVAL_MS) {
            throw new Error('登录已失效，距上次登录不到 1 小时，稍后再自动登录');
          }
          relogged = true;
          lastLoginAt = now();
          // 先记下尝试时间，进程中途退出也不会立刻再试。
          await store.writeSession({ cookies: [], lastLoginAt });
          const session = await login(credentials, machine.productId, { fetchImpl });
          jar = session.jar;
          usage = session.usage;
          log('[登录] RAKsmart 会话已失效，已重新登录');
        }
        results.push({ machine, usage });
      } catch (e) {
        secrets.push(...jar.secrets);
        if (e instanceof LoginStoppedError) {
          const reason = scrub(e);
          await store.writeSession({ cookies: [], lastLoginAt, stopped: reason });
          const done = new Set(results.map(result => result.machine));
          return [...results, ...machines.filter(item => !done.has(item))
            .map(item => ({ machine: item, error: `${reason}。自动登录已停用，请运行 node raksmart-login.js 重新登录` }))];
        }
        results.push({ machine, error: scrub(e) });
      }
    }
    await store.writeSession({ cookies: jar.cookies, lastLoginAt });
    return results;
  } catch (e) {
    return failAll(e);
  }
}

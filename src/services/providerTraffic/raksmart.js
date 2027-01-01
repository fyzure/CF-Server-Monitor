/**
 * RAKsmart 官方 API 没有流量字段，只能用客户中心的登录会话读取。
 *
 * - 账号密码只在登录请求的正文里出现；除了登录，只请求 ac=traffictotal（只读）；
 * - 会话和密码只发给 https 的 raksmart.com 及其子域名；
 * - 登录被拒绝、需要验证码或网站拒绝访问时抛出 stop 错误，由调用方停用自动登录，避免反复重试锁住账户；
 * - 使用如实的 User-Agent，不冒充浏览器。
 */

import { cleanDetail, ProviderError, providerFetch, PROVIDER_USER_AGENT } from './http.js';

export const LOGIN_URL = 'https://billing.raksmart.com/whmcs/medusa-login.php';
const USAGE_URL = 'https://billing.raksmart.com/whmcs/clientarea.php';
const MAX_REDIRECTS = 8;
const GIB = 1024 ** 3;
const VERIFICATION_PATTERN = /captcha|two-?factor|2fa|\botp\b|verif|challenge|验证码|两步|二次验证/i;

const stopError = (code, detail) => new ProviderError(code, detail, { stop: true });

export function isAllowedUrl(url) {
  return url.protocol === 'https:' && url.port === '' && !url.username
    && (url.hostname === 'raksmart.com' || url.hostname.endsWith('.raksmart.com'));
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
}

async function request(jar, url, { body, fetchImpl }) {
  if (!isAllowedUrl(url)) throw stopError('badRedirect', url.hostname);
  const headers = { 'User-Agent': PROVIDER_USER_AGENT, Accept: 'application/json, text/html;q=0.9, */*;q=0.8' };
  const cookie = jar.header(url);
  if (cookie) headers.Cookie = cookie;
  const response = await providerFetch(url.href, { method: body ? 'POST' : 'GET', headers, body, redirect: 'manual' }, fetchImpl);
  jar.store(url, response.headers.getSetCookie());
  // 403 / 429 是网站在拒绝程序访问，不换身份重试。
  if (response.status === 403 || response.status === 429) throw stopError('refused', `HTTP ${response.status}`);
  if (response.status >= 500) throw new ProviderError('network', `HTTP ${response.status}`);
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

export async function fetchRaksmartUsage(jar, productId, fetchImpl = fetch) {
  const url = new URL(USAGE_URL);
  url.search = new URLSearchParams({ action: 'productdetails', id: productId, ac: 'traffictotal', request_time: Date.now() });
  const response = await request(jar, url, { fetchImpl });
  // 未登录时网站会一路跳到注销地址再到登录页，这里不跟随。
  if (isRedirect(response) || response.status === 401) throw new ProviderError('sessionExpired');
  const data = parseJson(await response.text());
  if (!data) throw new ProviderError('sessionExpired');
  const used = data.data?.bwusage;
  const limit = data.data?.bwlimit;
  const isAmount = value => (typeof value === 'number' || /^\d+(\.\d+)?$/.test(value ?? '')) && Number(value) >= 0;
  if (!response.ok || data.status !== 'success' || !isAmount(used) || !isAmount(limit)) {
    throw new ProviderError('unexpectedResponse');
  }
  return { limit_bytes: Math.round(Number(limit) * GIB), used_bytes: Math.round(Number(used) * GIB) };
}

// 登录一次并返回新会话，只提交一次密码，不重试；probeProductId 用来确认登录真的生效。
export async function loginRaksmart({ username, password }, probeProductId, fetchImpl = fetch) {
  const jar = new CookieJar();
  let url = new URL(LOGIN_URL);
  let response = await request(jar, url, { body: new URLSearchParams({ username, password }), fetchImpl });

  for (let hop = 0; ; hop += 1) {
    let next = null;
    if (isRedirect(response)) {
      // 307/308 会要求把密码原样转发到另一个地址。
      if (response.status >= 307 && hop === 0) throw stopError('badRedirect');
      next = new URL(response.headers.get('location'), url);
    } else {
      const data = parseJson(await response.text());
      if (data && (data.success === false || data.status === 'error')) {
        const detail = cleanDetail(data.message || data.error) || `HTTP ${response.status}`;
        throw stopError(VERIFICATION_PATTERN.test(detail) ? 'verificationRequired' : 'loginRejected', detail);
      }
      const target = data && [data.redirect, data.redirect_url, data.url, data.data?.redirect, data.data?.redirect_url, data.data?.url]
        .find(value => typeof value === 'string' && value);
      if (target) next = new URL(target, url);
    }
    if (!next) break;
    if (hop >= MAX_REDIRECTS) throw stopError('badRedirect');
    if (next.searchParams.get('error')) throw stopError('loginRejected', cleanDetail(next.searchParams.get('error')));
    if (VERIFICATION_PATTERN.test(`${next.pathname} ${next.searchParams.get('rp') || ''}`)) throw stopError('verificationRequired');
    url = next;
    response = await request(jar, url, { fetchImpl });
  }

  try {
    return { jar, usage: await fetchRaksmartUsage(jar, probeProductId, fetchImpl) };
  } catch (e) {
    if (e.code === 'sessionExpired') throw stopError('loginNotEffective');
    throw e;
  }
}

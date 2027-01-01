/**
 * RackNerd（SolusVM 客户端 API）。key/hash 还能开关机，所以 action 固定为 info，不提供可配置入口；
 * 凭据只放在 POST 正文里。
 */

import { cleanDetail, ProviderError, providerFetch, PROVIDER_USER_AGENT } from './http.js';

const RACKNERD_API = 'https://ctrl.racknerd.com/api/client/command.php';

// rdtype=json 返回 JSON；部分 SolusVM 版本会忽略它而返回 <tag>value</tag>。
export function parseInfoResponse(body) {
  const text = String(body).trim();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = Object.fromEntries([...text.matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map(match => [match[1], match[2]]));
  }

  if (data?.status !== 'success') {
    const detail = cleanDetail(data?.statusmsg);
    throw new ProviderError(detail ? 'apiRejected' : 'unexpectedResponse', detail);
  }
  // bw = total,used,free,percent（字节）
  const [total, used] = String(data.bw ?? '').split(',')
    .map(value => value.trim())
    .map(value => (/^\d+(\.\d+)?$/.test(value) ? Math.round(Number(value)) : NaN));
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(used)) throw new ProviderError('unexpectedResponse');
  return { limit_bytes: total, used_bytes: used };
}

export async function fetchRackNerdUsage({ key, hash }, fetchImpl = fetch) {
  const response = await providerFetch(RACKNERD_API, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'User-Agent': PROVIDER_USER_AGENT },
    body: new URLSearchParams({ key, hash, action: 'info', bw: '1', rdtype: 'json' })
  }, fetchImpl);
  if (response.status === 403 || response.status === 429) throw new ProviderError('refused', `HTTP ${response.status}`);
  if (!response.ok) throw new ProviderError('unexpectedResponse', `HTTP ${response.status}`);
  return parseInfoResponse(await response.text());
}

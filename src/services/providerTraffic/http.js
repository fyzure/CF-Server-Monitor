export const PROVIDER_USER_AGENT = 'cf-monitor-provider-traffic/1.0';
export const PROVIDER_REQUEST_TIMEOUT_MS = 8_000;

/**
 * 读取厂商流量时的错误。code 对应前端文案 providerErr_<code>，detail 是已清理的厂商原话。
 * stop 为 true 表示不应自动重试（例如登录被拒绝），要等用户处理。
 */
export class ProviderError extends Error {
  constructor(code, detail = '', { stop = false } = {}) {
    super(code);
    this.name = 'ProviderError';
    this.code = code;
    this.detail = detail;
    this.stop = stop;
  }
}

export function cleanDetail(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

// 网络错误可能带出请求地址，只保留固定的错误码。
export async function providerFetch(url, init, fetchImpl) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
  } catch (_) {
    throw new ProviderError('network');
  }
}

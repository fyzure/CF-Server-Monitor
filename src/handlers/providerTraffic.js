import { clearServersListCache, getAllServers } from '../utils/cache.js';
import {
  PROVIDER_TRAFFIC_FUTURE_TOLERANCE_MS,
  PROVIDER_TRAFFIC_MAX_ITEMS,
  PROVIDER_TRAFFIC_MAX_REQUEST_BYTES
} from '../utils/config.js';
import {
  AppError,
  createBadRequestResponse,
  createErrorResponse,
  createSuccessResponse,
  createUnauthorizedResponse
} from '../utils/errors.js';
import { saveProviderTraffic } from '../utils/providerTraffic.js';

function isByteCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function normalizeItem(item, now) {
  if (!item || typeof item !== 'object') return null;
  const { id, used_bytes, limit_bytes, fetched_at } = item;
  if (typeof id !== 'string' || !id) return null;
  if (!isByteCount(used_bytes) || !isByteCount(limit_bytes)) return null;
  if (!Number.isSafeInteger(fetched_at) || fetched_at <= 0) return null;
  if (fetched_at > now + PROVIDER_TRAFFIC_FUTURE_TOLERANCE_MS) return null;
  return { id, used_bytes, limit_bytes, fetched_at: Math.min(fetched_at, now) };
}

// POST /provider-traffic：与探针 /update 使用同一个上报密钥（API_SECRET）。
export async function handleProviderTraffic(request, env) {
  let data;
  try {
    const body = await request.text();
    if (body.length > PROVIDER_TRAFFIC_MAX_REQUEST_BYTES) {
      return createErrorResponse(new AppError('Payload too large', 413), false);
    }
    data = JSON.parse(body);
  } catch (_) {
    return createBadRequestResponse('invalidJson');
  }

  if (!data || data.secret !== env.API_SECRET) {
    return createUnauthorizedResponse('Invalid secret');
  }
  if (!Array.isArray(data.items) || data.items.length === 0 || data.items.length > PROVIDER_TRAFFIC_MAX_ITEMS) {
    return createBadRequestResponse('Invalid items');
  }

  const now = Date.now();
  const items = data.items.map(item => normalizeItem(item, now));
  if (items.includes(null)) return createBadRequestResponse('Invalid items');

  try {
    let knownIds = new Set((await getAllServers(env.DB)).map(server => server.id));
    if (items.some(item => !knownIds.has(item.id))) {
      // 列表缓存可能早于刚新增的服务器，未命中时强制刷新一次。
      clearServersListCache();
      knownIds = new Set((await getAllServers(env.DB)).map(server => server.id));
    }
    const accepted = items.filter(item => knownIds.has(item.id));
    const unknown = items.filter(item => !knownIds.has(item.id)).map(item => item.id);
    if (accepted.length > 0) await saveProviderTraffic(env.DB, accepted);
    return createSuccessResponse({ success: true, saved: accepted.length, unknown });
  } catch (e) {
    return createErrorResponse(e);
  }
}

/**
 * 厂商口径的流量用量：由定时任务读取（见 services/providerTraffic），这张表只保存用量数字，不保存任何厂商凭据。
 * 与探针统计的 net_rx_monthly / net_tx_monthly 相互独立，互不覆盖。
 */

import { debug } from './settings.js';
import { PROVIDER_TRAFFIC_CACHE_TTL_MS, PROVIDER_TRAFFIC_STALE_MS } from './config.js';

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS provider_traffic (
    server_id TEXT PRIMARY KEY,
    used_bytes INTEGER NOT NULL,
    limit_bytes INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL
  )
`;

let cache = null;

export function clearProviderTrafficCache() {
  cache = null;
}

// 独立的新表在首次写入时创建，不改动 servers 表，也不触发“需要升级数据库”的提示。
export async function saveProviderTraffic(db, items) {
  await db.prepare(CREATE_TABLE_SQL).run();
  // 乱序或重放的旧数据不得覆盖较新的读数。
  await db.batch(items.map(item => db.prepare(`
    INSERT INTO provider_traffic (server_id, used_bytes, limit_bytes, fetched_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(server_id) DO UPDATE SET
      used_bytes = excluded.used_bytes,
      limit_bytes = excluded.limit_bytes,
      fetched_at = excluded.fetched_at
    WHERE excluded.fetched_at >= provider_traffic.fetched_at
  `).bind(item.id, item.used_bytes, item.limit_bytes, item.fetched_at)));
  clearProviderTrafficCache();
}

export async function deleteProviderTraffic(db, serverId) {
  try {
    await db.prepare('DELETE FROM provider_traffic WHERE server_id = ?').bind(serverId).run();
  } catch (e) {
    // 从未读取过厂商流量时表不存在，不影响删除服务器。
    debug('清理厂商流量失败:', e);
  }
  clearProviderTrafficCache();
}

// 首次读取前表还不存在，等同于没有接入；其他错误则无法判断是否接入。
const isMissingTable = error => /no such table/i.test(String(error?.message || error));

async function loadProviderTrafficRows(db) {
  const now = Date.now();
  if (cache && now - cache.time < PROVIDER_TRAFFIC_CACHE_TTL_MS) return cache.rows;
  try {
    const { results } = await db.prepare(
      'SELECT server_id, used_bytes, limit_bytes, fetched_at FROM provider_traffic'
    ).all();
    cache = {
      rows: new Map((results || [])
        .filter(row => row?.server_id)
        .map(row => [String(row.server_id), row])),
      time: now
    };
  } catch (e) {
    debug('读取厂商流量失败:', e);
    if (!cache && !isMissingTable(e)) throw e;
    cache = { rows: isMissingTable(e) ? new Map() : cache.rows, time: now };
  }
  return cache.rows;
}

function toProviderTraffic(row) {
  return row ? {
    used_bytes: Number(row.used_bytes) || 0,
    limit_bytes: Number(row.limit_bytes) || 0,
    fetched_at: Number(row.fetched_at) || 0,
    stale: Date.now() - Number(row.fetched_at) > PROVIDER_TRAFFIC_STALE_MS
  } : null;
}

/**
 * 有读数即视为“已接入厂商流量”：额度、用量和告警都以厂商为准，探针不再每月重置。
 * 移除机器或清除凭据会删掉读数，自动恢复服务器自己保存的限制和重置日。
 * 无法判断是否接入时抛出异常，调用方应跳过本次处理，而不是当作未接入。
 */
export async function getProviderTraffic(db, serverId) {
  return toProviderTraffic((await loadProviderTrafficRows(db)).get(String(serverId)));
}

export async function listProviderTrafficServers(db) {
  clearProviderTrafficCache();
  return [...(await loadProviderTrafficRows(db)).keys()];
}

// 始终写入 provider_traffic 字段（无数据为 null），前端合并时才能清掉旧值。
export async function attachProviderTraffic(db, servers) {
  const rows = await loadProviderTrafficRows(db).catch(() => new Map());
  for (const server of servers) {
    server.provider_traffic = toProviderTraffic(rows.get(String(server.id)));
  }
}

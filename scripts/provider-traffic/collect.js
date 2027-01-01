#!/usr/bin/env node
/**
 * 厂商流量采集：读取 RackNerd（SolusVM 客户端 API）和 RAKsmart（见 raksmart.js）的用量，
 * 只把用量数字推送给 cf-monitor。
 *
 *   node collect.js [--dir <配置目录>] [--dry-run]
 *
 * 安全约束：
 * - 厂商 key/hash 还能开关机，所以 action 固定为 info，不提供任何可配置入口；
 * - key/hash 只放在 POST 正文里，不进 URL；报错信息先去掉凭据再输出；
 * - 推送给 cf-monitor 的内容只有服务器 id、用量、额度和读取时间。
 */

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { collectRaksmart, createStore } from './raksmart.js';

const RACKNERD_API = 'https://ctrl.racknerd.com/api/client/command.php';
const REQUEST_TIMEOUT_MS = 20_000;
const USER_AGENT = 'cf-monitor-provider-traffic/1.0';

export function parseEnv(text) {
  const env = {};
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

export function redact(message, secrets) {
  return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join('***'), String(message));
}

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
    throw new Error(`厂商接口未返回成功：${data?.statusmsg || '响应无法识别'}`);
  }
  // bw = total,used,free,percent（字节）
  const fields = String(data.bw ?? '').split(',').map(value => value.trim());
  const [total, used] = fields.map(value => (/^\d+(\.\d+)?$/.test(value) ? Math.round(Number(value)) : NaN));
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(used)) {
    throw new Error('厂商接口没有返回可用的流量字段');
  }
  return { limit_bytes: total, used_bytes: used };
}

export async function fetchRackNerdUsage({ key, hash }, fetchImpl = fetch) {
  const response = await fetchImpl(RACKNERD_API, {
    method: 'POST',
    redirect: 'error',
    headers: { 'User-Agent': USER_AGENT },
    body: new URLSearchParams({ key, hash, action: 'info', bw: '1', rdtype: 'json' }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`厂商接口返回 HTTP ${response.status}`);
  return parseInfoResponse(await response.text());
}

export async function pushUsage({ url, secret }, items, fetchImpl = fetch) {
  const response = await fetchImpl(new URL('/provider-traffic', url), {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ secret, items }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`cf-monitor 返回 HTTP ${response.status}`);
  const result = await response.json();
  if (result.unknown?.length) throw new Error(`cf-monitor 里没有这些服务器：${result.unknown.join(', ')}`);
  return result;
}

const toGb = bytes => (bytes / 1024 ** 3).toFixed(2);

export async function run({ config, env, raksmartStore, dryRun = false, fetchImpl = fetch, log = console.log, now = Date.now }) {
  const machines = config.machines || [];
  const secrets = [env.CF_MONITOR_SECRET, ...machines.flatMap(machine => [env[machine.keyVar], env[machine.hashVar]])];
  const items = [];
  let failures = 0;
  const fail = (name, error) => {
    failures += 1;
    log(`[失败] ${name}：${redact(error?.message || error, secrets)}`);
  };

  const succeed = (machine, usage) => {
    items.push({ id: machine.serverId, ...usage, fetched_at: now() });
    log(`[读取] ${machine.name}：已用 ${toGb(usage.used_bytes)} GB / 额度 ${toGb(usage.limit_bytes)} GB`);
  };

  for (const machine of machines) {
    try {
      const key = env[machine.keyVar];
      const hash = env[machine.hashVar];
      if (!key || !hash) throw new Error(`还没有填写 ${machine.keyVar} / ${machine.hashVar}`);
      succeed(machine, await fetchRackNerdUsage({ key, hash }, fetchImpl));
    } catch (e) {
      // 单台失败不影响其他机器；cf-monitor 保留它的上次读数，超时后自动标记过期。
      fail(machine.name, e);
    }
  }

  if (config.raksmart?.length > 0) {
    for (const { machine, usage, error } of await collectRaksmart(config.raksmart, raksmartStore, { fetchImpl, log, now })) {
      if (usage) succeed(machine, usage);
      else fail(machine.name, error);
    }
  }

  if (!dryRun && items.length > 0) {
    try {
      if (!env.CF_MONITOR_SECRET) throw new Error('还没有填写 CF_MONITOR_SECRET');
      await pushUsage({ url: config.monitorUrl, secret: env.CF_MONITOR_SECRET }, items, fetchImpl);
      log(`[推送] 已更新 ${items.length} 台`);
    } catch (e) {
      fail('推送', e);
    }
  }
  return failures;
}

// 凭据文件只允许属主读写；权限过宽时拒绝运行。
async function readPrivateEnv(file, optional = false) {
  try {
    const { mode } = await stat(file);
    if (mode & 0o077) throw new Error(`${file} 的权限过宽，请先执行 chmod 600`);
    return parseEnv(await readFile(file, 'utf8'));
  } catch (e) {
    if (optional && e.code === 'ENOENT') return {};
    throw e;
  }
}

async function main(argv) {
  const dirIndex = argv.indexOf('--dir');
  const dir = dirIndex >= 0 ? argv[dirIndex + 1] : path.join(homedir(), '.config', 'cf-traffic');
  const dryRun = argv.includes('--dry-run');
  const config = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  const env = {
    ...await readPrivateEnv(path.join(dir, 'credentials.env')),
    ...await readPrivateEnv(path.join(dir, 'monitor.env'), dryRun)
  };
  const failures = await run({ config, env, raksmartStore: createStore(dir), dryRun });
  if (failures > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => {
    console.error(`[失败] ${e.message}`);
    process.exitCode = 1;
  });
}

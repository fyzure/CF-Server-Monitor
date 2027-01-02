/**
 * 厂商流量：由 Worker 定时读取 RackNerd / RAKsmart 的用量，写入 provider_traffic 表。
 * 凭据在管理后台填写，只写不读，见 vault.js。
 */

import { getAllServers } from '../../utils/cache.js';
import { scheduleAgentConfigChanged } from '../../utils/agentConfigNotify.js';
import { deleteProviderTraffic, listProviderTrafficServers, saveProviderTraffic } from '../../utils/providerTraffic.js';
import { ProviderError } from './http.js';
import { fetchRackNerdUsage } from './racknerd.js';
import { CookieJar, fetchRaksmartUsage, loginRaksmart } from './raksmart.js';
import { createVault, isVaultReady } from './vault.js';

const LOCK_TTL_MS = 2 * 60_000;
// 会话频繁失效时限制自动登录次数。比每小时的读取间隔略短，否则几秒误差就会让登录隔次跳过。
export const AUTO_LOGIN_INTERVAL_MS = 50 * 60_000;
const MAX_MACHINES = 50;

const RAKSMART_SECRET = 'secret:raksmart';
const RAKSMART_SESSION = 'secret:raksmart-session';
const rackNerdSecret = serverId => `secret:racknerd:${serverId}`;

const EMPTY_MACHINES = { raksmart: [], racknerd: [] };

async function loadMachines(vault, db) {
  const machines = { ...EMPTY_MACHINES, ...await vault.getJson('machines', {}) };
  // 服务器被删除后，对应的机器自动失效。
  const ids = new Set((await getAllServers(db)).map(server => String(server.id)));
  return {
    raksmart: machines.raksmart.filter(machine => ids.has(machine.server_id)),
    racknerd: machines.racknerd.filter(machine => ids.has(machine.server_id))
  };
}

// 厂商原话里可能带出账号，写入状态前去掉。
function toFailure(error, secrets, now) {
  const known = error instanceof ProviderError;
  const detail = known
    ? secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join('***'), error.detail)
    : '';
  return { ok: false, code: known ? error.code : 'internal', detail, at: now };
}

async function readRackNerd({ vault, machines, fetchImpl, now, report }) {
  for (const { server_id: serverId } of machines) {
    const secrets = [];
    try {
      const credentials = await vault.getSecret(rackNerdSecret(serverId));
      if (!credentials) continue;
      secrets.push(credentials.key, credentials.hash);
      report.succeed(serverId, await fetchRackNerdUsage(credentials, fetchImpl));
    } catch (e) {
      report.fail(serverId, toFailure(e, secrets, now()));
    }
  }
}

async function readRaksmart({ vault, machines, state, manual, fetchImpl, now, report }) {
  if (machines.length === 0) return;
  const secrets = [];
  const failAll = error => machines.forEach(machine => report.fail(machine.server_id, toFailure(error, secrets, now())));
  let credentials;
  let jar;
  try {
    credentials = await vault.getSecret(RAKSMART_SECRET);
    if (!credentials) return;
    secrets.push(credentials.password, credentials.username);
    // 停用后只有用户重新保存或手动测试才会再登录。
    if (state.raksmart.stopped && !manual) return;
    const session = await vault.getSecret(RAKSMART_SESSION).catch(() => null);
    jar = new CookieJar(session?.cookies || []);
  } catch (e) {
    failAll(e);
    return;
  }

  let relogged = false;
  for (const machine of machines) {
    try {
      let usage;
      try {
        usage = await fetchRaksmartUsage(jar, machine.product_id, fetchImpl);
      } catch (e) {
        if (e.code !== 'sessionExpired' || relogged) throw e;
        if (!manual && now() - (state.raksmart.last_login_at || 0) < AUTO_LOGIN_INTERVAL_MS) throw new ProviderError('loginTooSoon');
        relogged = true;
        // 先记下尝试时间，中途被终止也不会立刻再登录。
        state.raksmart = { last_login_at: now(), stopped: null };
        await vault.setJson('state', state);
        ({ jar, usage } = await loginRaksmart(credentials, machine.product_id, fetchImpl));
      }
      report.succeed(machine.server_id, usage);
    } catch (e) {
      if (e.stop) {
        const { code, detail } = toFailure(e, secrets, now());
        state.raksmart.stopped = { code, detail, at: now() };
        await vault.remove(RAKSMART_SESSION);
        failAll(e);
        return;
      }
      report.fail(machine.server_id, toFailure(e, secrets, now()));
    }
  }
  state.raksmart.stopped = null;
  await vault.setSecret(RAKSMART_SESSION, { cookies: jar.cookies });
}

/**
 * 读取一次全部已填写凭据的机器。正在读取或保存时直接返回 { busy: true }。
 * 单台失败不影响其他机器；失败的机器保留上次读数，超时后标记为过期。
 */
export async function collectProviderTraffic(env, { manual = false, fetchImpl = fetch, now = Date.now } = {}) {
  if (!isVaultReady(env)) return { skipped: true };
  const vault = createVault(env);
  await vault.init();
  const token = await vault.acquireLock(LOCK_TTL_MS, now());
  if (!token) return { busy: true };

  try {
    const machines = await loadMachines(vault, env.DB);
    const saved = await vault.getJson('state', {});
    const state = { results: {}, raksmart: { last_login_at: 0, stopped: null, ...saved.raksmart } };
    for (const { server_id: id } of [...machines.racknerd, ...machines.raksmart]) {
      if (saved.results?.[id]) state.results[id] = saved.results[id];
    }

    const items = [];
    const report = {
      succeed(id, usage) {
        const at = now();
        // 之前已登录成功但另一台触发停用时，以最后一次结果为准。
        state.results[id] = { ok: true, code: '', detail: '', at };
        items.push({ id, ...usage, fetched_at: at });
      },
      fail(id, failure) {
        if (state.results[id]?.ok && state.results[id].at >= startedAt) return;
        state.results[id] = failure;
      }
    };
    const startedAt = now();
    await readRackNerd({ vault, machines: machines.racknerd, fetchImpl, now, report });
    await readRaksmart({ vault, machines: machines.raksmart, state, manual, fetchImpl, now, report });
    if (items.length > 0) await notifyAgentsOfChanges(env, () => saveProviderTraffic(env.DB, items));
    await vault.setJson('state', state);
    return { updated: items.length };
  } finally {
    await vault.releaseLock(token);
  }
}

// 服务器开始或停止使用厂商流量时，是否每月重置随之改变，要通知对应的探针重新取配置。
async function notifyAgentsOfChanges(env, operation) {
  const list = () => listProviderTrafficServers(env.DB).catch(() => null);
  const before = await list();
  try {
    return await operation();
  } finally {
    const after = before && await list();
    if (after) {
      const changed = [...before.filter(id => !after.includes(id)), ...after.filter(id => !before.includes(id))];
      await Promise.all(changed.map(id => scheduleAgentConfigChanged(env, null, id)));
    }
  }
}

// 定时任务入口：出错只记录固定文字，不输出可能带凭据的原始错误。
export async function runScheduledProviderTraffic(env) {
  try {
    await collectProviderTraffic(env);
  } catch (e) {
    console.error('[厂商流量] 定时读取失败:', e?.name || 'Error');
  }
}

// 只返回是否已填写和最近一次结果，不返回任何凭据。
export async function getProviderTrafficStatus(env) {
  const vault = createVault(env);
  await vault.init();
  const [machines, filled, state, running] = await Promise.all([
    loadMachines(vault, env.DB), vault.listSecrets(), vault.getJson('state', {}), vault.isLocked()
  ]);
  const result = id => state.results?.[id] || null;
  return {
    ready: isVaultReady(env),
    running,
    raksmart: {
      filled: filled.has(RAKSMART_SECRET),
      stopped: state.raksmart?.stopped || null,
      last_login_at: state.raksmart?.last_login_at || 0,
      machines: machines.raksmart.map(machine => ({ ...machine, result: result(machine.server_id) }))
    },
    racknerd: {
      machines: machines.racknerd.map(machine => ({
        ...machine, filled: filled.has(rackNerdSecret(machine.server_id)), result: result(machine.server_id)
      }))
    }
  };
}

const text = (value, max) => (typeof value === 'string' && value.length <= max ? value : null);

// 两项都留空表示不修改；只填一项视为漏填。
function readPair(source, fields) {
  const values = fields.map(([name, max, keepSpaces]) => {
    const value = text(source?.[name] ?? '', max);
    if (value === null) throw new ProviderError('invalidInput');
    return keepSpaces ? value : value.trim();
  });
  if (values.every(value => value === '')) return null;
  if (values.some(value => value === '')) throw new ProviderError('bothRequired');
  return Object.fromEntries(fields.map(([name], index) => [name, values[index]]));
}

export async function saveProviderCredentials(env, input) {
  if (!isVaultReady(env)) throw new ProviderError('keyMissing');
  const raksmartMachines = input?.raksmart?.machines;
  const racknerdMachines = input?.racknerd?.machines;
  if (!Array.isArray(raksmartMachines) || !Array.isArray(racknerdMachines)) throw new ProviderError('invalidInput');
  const all = [...raksmartMachines, ...racknerdMachines];
  if (all.length > MAX_MACHINES) throw new ProviderError('invalidInput');

  const serverIds = new Set((await getAllServers(env.DB)).map(server => String(server.id)));
  const seen = new Set();
  for (const machine of all) {
    if (!serverIds.has(machine?.server_id)) throw new ProviderError('invalidInput');
    if (seen.has(machine.server_id)) throw new ProviderError('duplicateServer');
    seen.add(machine.server_id);
  }
  if (raksmartMachines.some(machine => !/^\d{1,12}$/.test(machine.product_id))) throw new ProviderError('invalidInput');

  const account = readPair(input.raksmart, [['username', 254], ['password', 256, true]]);
  const keys = racknerdMachines.map(machine => [machine.server_id, readPair(machine, [['key', 256], ['hash', 256]])]);

  await withLock(env, async vault => {
    const previous = { ...EMPTY_MACHINES, ...await vault.getJson('machines', {}) };
    await vault.setJson('machines', {
      raksmart: raksmartMachines.map(({ server_id, product_id }) => ({ server_id, product_id })),
      racknerd: racknerdMachines.map(({ server_id }) => ({ server_id }))
    });
    for (const [serverId, pair] of keys) {
      if (pair) await vault.setSecret(rackNerdSecret(serverId), pair);
    }
    const rackNerdIds = new Set(keys.map(([serverId]) => serverId));
    for (const { server_id: id } of previous.racknerd) {
      if (!rackNerdIds.has(id)) await vault.remove(rackNerdSecret(id));
    }
    for (const { server_id: id } of [...previous.raksmart, ...previous.racknerd]) {
      if (!seen.has(id)) await deleteProviderTraffic(env.DB, id);
    }
    if (account) {
      await vault.setSecret(RAKSMART_SECRET, account);
      await resetRaksmartLogin(vault);
    }
  });
}

async function resetRaksmartLogin(vault) {
  await vault.remove(RAKSMART_SESSION);
  const state = await vault.getJson('state', {});
  await vault.setJson('state', { ...state, raksmart: { last_login_at: 0, stopped: null } });
}

// 删除服务器时一并清掉它的读数和凭据。
export async function forgetProviderServer(db, serverId) {
  await deleteProviderTraffic(db, serverId);
  try {
    await db.prepare('DELETE FROM provider_vault WHERE name = ?').bind(rackNerdSecret(serverId)).run();
  } catch (_) {
    // 从未使用过厂商流量时表不存在，不影响删除服务器。
  }
}

// 清除凭据和已有读数，保留机器对应关系，方便以后重新填写。
export async function clearProviderCredentials(env, provider) {
  if (provider !== 'raksmart' && provider !== 'racknerd') throw new ProviderError('invalidInput');
  await withLock(env, async vault => {
    const machines = { ...EMPTY_MACHINES, ...await vault.getJson('machines', {}) }[provider];
    if (provider === 'raksmart') {
      await vault.remove(RAKSMART_SECRET);
      await resetRaksmartLogin(vault);
    } else {
      for (const name of await vault.listSecrets()) {
        if (name.startsWith(rackNerdSecret(''))) await vault.remove(name);
      }
    }
    const state = await vault.getJson('state', {});
    for (const { server_id: id } of machines) {
      if (state.results) delete state.results[id];
      await deleteProviderTraffic(env.DB, id);
    }
    await vault.setJson('state', state);
  });
}

async function withLock(env, callback) {
  const vault = createVault(env);
  await vault.init();
  const token = await vault.acquireLock(LOCK_TTL_MS);
  if (!token) throw new ProviderError('busy');
  try {
    await notifyAgentsOfChanges(env, () => callback(vault));
  } finally {
    await vault.releaseLock(token);
  }
}

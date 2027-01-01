/**
 * 厂商凭据的存储：独立的 D1 表，机密值用 AES-GCM 加密。
 * 加密密钥由 Worker Secret PROVIDER_CREDENTIALS_KEY 派生，不写入 D1；换掉它之后旧值无法解密，需要重新填写。
 * 这张表不在服务器/设置的导出范围内，机密值也没有任何读取接口。
 */

import { ProviderError } from './http.js';

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS provider_vault (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;
const MIN_SECRET_LENGTH = 32;
const KEY_INFO = new TextEncoder().encode('cf-monitor/provider-vault/v1');

const toBase64 = bytes => btoa(String.fromCharCode(...bytes));
const fromBase64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));

export const isVaultReady = env => typeof env.PROVIDER_CREDENTIALS_KEY === 'string'
  && env.PROVIDER_CREDENTIALS_KEY.length >= MIN_SECRET_LENGTH;

async function deriveKey(env) {
  if (!isVaultReady(env)) throw new ProviderError('keyMissing');
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.PROVIDER_CREDENTIALS_KEY), 'HKDF', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: KEY_INFO },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

// 行名作为附加认证数据，密文不能被挪到另一行使用。
const additionalData = name => new TextEncoder().encode(name);

export function createVault(env) {
  const db = env.DB;
  let key = null;
  const getKey = () => (key ||= deriveKey(env));

  const vault = {
    init: () => db.prepare(CREATE_TABLE_SQL).run(),

    async getRaw(name) {
      const row = await db.prepare('SELECT value FROM provider_vault WHERE name = ?').bind(name).first();
      return row?.value ?? null;
    },
    setRaw: (name, value, now = Date.now()) => db.prepare(`
      INSERT INTO provider_vault (name, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).bind(name, value, now).run(),
    remove: name => db.prepare('DELETE FROM provider_vault WHERE name = ?').bind(name).run(),

    async getJson(name, fallback) {
      try {
        return JSON.parse(await vault.getRaw(name)) ?? fallback;
      } catch (_) {
        return fallback;
      }
    },
    setJson: (name, value) => vault.setRaw(name, JSON.stringify(value)),

    async listSecrets() {
      const { results } = await db.prepare("SELECT name FROM provider_vault WHERE name LIKE 'secret:%'").all();
      return new Set((results || []).map(row => row.name));
    },
    async setSecret(name, value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: additionalData(name) },
        await getKey(), new TextEncoder().encode(JSON.stringify(value))
      );
      await vault.setRaw(name, `v1.${toBase64(iv)}.${toBase64(new Uint8Array(data))}`);
    },
    // 没有保存过返回 null；密钥换过或内容损坏时报 keyChanged。
    async getSecret(name) {
      const raw = await vault.getRaw(name);
      if (raw === null) return null;
      const cryptoKey = await getKey();
      try {
        const [version, iv, data] = raw.split('.');
        if (version !== 'v1') throw new Error('version');
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromBase64(iv), additionalData: additionalData(name) }, cryptoKey, fromBase64(data)
        );
        return JSON.parse(new TextDecoder().decode(plain));
      } catch (_) {
        throw new ProviderError('keyChanged');
      }
    },

    // 读取、登录和保存互斥，避免同时登录两次，或用旧密码的结果覆盖刚保存的新密码。
    async acquireLock(ttlMs, now = Date.now()) {
      const token = crypto.randomUUID();
      const result = await db.prepare(`
        INSERT INTO provider_vault (name, value, updated_at) VALUES ('lock', ?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE provider_vault.updated_at <= ?
      `).bind(token, now + ttlMs, now).run();
      return result.meta.changes > 0 ? token : null;
    },
    releaseLock: token => db.prepare("DELETE FROM provider_vault WHERE name = 'lock' AND value = ?").bind(token).run(),
    async isLocked(now = Date.now()) {
      const row = await db.prepare("SELECT updated_at FROM provider_vault WHERE name = 'lock'").first();
      return Number(row?.updated_at) > now;
    }
  };
  return vault;
}

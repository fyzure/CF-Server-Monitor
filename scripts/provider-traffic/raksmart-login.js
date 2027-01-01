#!/usr/bin/env node
/**
 * 交互式登录 RAKsmart：在自己的终端里输入账号和密码，登录成功后保存到本机，供 collect.js 定时读取流量。
 *
 *   node raksmart-login.js [--dir <配置目录>]            登录并显示两台的用量
 *   node raksmart-login.js --forget [--dir <配置目录>]   删除本机保存的账号密码和会话
 *
 * 密码不回显；输出里没有账号、密码和会话，可以放心复制。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createStore, fetchUsage, login } from './raksmart.js';

const toGb = bytes => (bytes / 1024 ** 3).toFixed(2);

// 只在真正的终端里运行，避免密码经管道或脚本传入。
export function ask(question, { hidden = false, input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    let value = '';
    output.write(question);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    const finish = error => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = chunk => {
      // 忽略方向键等控制序列以及粘贴标记。
      for (const char of chunk.replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '')) {
        if (char === '\r' || char === '\n') return finish();
        if (char === '\x03' || char === '\x04') return finish(new Error('已取消，没有登录'));
        if (char === '\x7f' || char === '\b') {
          if (!value) continue;
          value = [...value].slice(0, -1).join('');
          if (!hidden) output.write('\b \b');
        } else if (char >= ' ') {
          value += char;
          if (!hidden) output.write(char);
        }
      }
    };
    input.on('data', onData);
  });
}

export async function signIn({ machines, store, credentials, fetchImpl = fetch, log = console.log, now = Date.now }) {
  const scrub = text => [credentials.password, credentials.username]
    .reduce((result, secret) => result.split(secret).join('***'), String(text));
  let session;
  try {
    session = await login(credentials, machines[0].productId, { fetchImpl, trace: line => log(`  ${scrub(line)}`) });
  } catch (e) {
    throw new Error(`${scrub(e.message)}。账号密码没有保存，也不会自动重试`);
  }
  await store.writeCredentials({ username: credentials.username, password: credentials.password });
  await store.writeSession({ cookies: session.jar.cookies, lastLoginAt: now() });
  log('[成功] 已登录 RAKsmart');

  let failures = 0;
  for (const [index, machine] of machines.entries()) {
    try {
      const usage = index === 0 ? session.usage : await fetchUsage(session.jar, machine.productId, fetchImpl);
      log(`[读取] ${machine.name}：已用 ${toGb(usage.used_bytes)} GB / 额度 ${toGb(usage.limit_bytes)} GB`);
    } catch (e) {
      failures += 1;
      log(`[失败] ${machine.name}：${scrub(e.message)}`);
    }
  }
  return failures;
}

async function main(argv) {
  const dirIndex = argv.indexOf('--dir');
  const dir = dirIndex >= 0 ? argv[dirIndex + 1] : path.join(homedir(), '.config', 'cf-traffic');
  if (!dir) throw new Error('--dir 后面要写配置目录');
  const store = createStore(dir);
  if (argv.includes('--forget')) {
    await store.clear();
    console.log('[完成] 已删除本机保存的 RAKsmart 账号密码和会话');
    return;
  }

  const config = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  const machines = config.raksmart || [];
  if (machines.length === 0) throw new Error('config.json 里没有 raksmart 机器');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请直接在终端里运行，不要用管道');

  await mkdir(dir, { recursive: true, mode: 0o700 });
  console.log('登录 RAKsmart（密码输入时不显示）');
  const username = (await ask('邮箱：')).trim();
  const password = await ask('密码：', { hidden: true });
  if (!username || !password) throw new Error('邮箱和密码都要填写');
  if (await signIn({ machines, store, credentials: { username, password } }) > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => {
    console.error(`[失败] ${e.message}`);
    process.exitCode = 1;
  });
}

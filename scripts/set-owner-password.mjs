#!/usr/bin/env node
/**
 * 设置主人密码。
 *
 *   pnpm set-password -- --local    写入 .dev.vars（本地开发用；不会覆盖其他键）
 *   pnpm set-password               把 OWNER_CREDENTIAL 与 SESSION_SECRET 打印到标准输出，供部署时写入 secret
 *
 * 密码只在输入提示里读取，不写进 shell 历史，也不会被打印。
 * 拉伸在本地完成（PBKDF2-HMAC-SHA256，600,000 次），站点存的是拉伸后的凭据。
 * 交互模式下需要 TTY；非交互（管道）模式下从 stdin 读取两行：密码、确认密码。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ITERATIONS = 600_000;
const args = new Set(process.argv.slice(2));

function b64url(buffer) {
  return buffer.toString('base64url');
}

function askHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(question);
    stdin.resume();
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      try { stdin.setRawMode(false); } catch { /* ignore */ }
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          reject(new Error('已取消'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else if (ch >= ' ') {
          value += ch;
        }
      }
    };
    stdin.on('data', onData);
  });
}

function readPipedLines() {
  const text = fs.readFileSync(0, 'utf8');
  return text.split(/\r?\n/);
}

function upsertVars(text, updates) {
  const lines = text ? text.split(/\r?\n/) : [];
  const seen = new Set();
  const out = lines.map((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && Object.prototype.hasOwnProperty.call(updates, match[1])) {
      seen.add(match[1]);
      return `${match[1]}=${updates[match[1]]}`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) out.push(`${key}=${value}`);
  }
  return out.join('\n').replace(/\n+$/, '') + '\n';
}

async function main() {
  let password = '';
  let confirm = '';

  if (process.stdin.isTTY) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      password = await askHidden('设置主人密码（至少 10 个字符，输入不回显）：');
      if (password.length < 10) {
        console.error('密码太短，至少 10 个字符。');
        continue;
      }
      if (password.length > 256) {
        console.error('密码太长（最多 256 个字符）。');
        continue;
      }
      confirm = await askHidden('再输入一次确认：');
      if (password !== confirm) {
        console.error('两次输入不一致，请重新输入。');
        continue;
      }
      break;
    }
  } else {
    const lines = readPipedLines();
    password = lines[0] ?? '';
    confirm = lines[1] ?? password;
  }

  if (password.length < 10) {
    console.error('密码至少 10 个字符，未做任何更改。');
    process.exit(1);
  }
  if (password !== confirm) {
    console.error('两次输入不一致，未做任何更改。');
    process.exit(1);
  }

  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
  const credential = `pbkdf2-sha256$${ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;

  if (args.has('--local')) {
    const devVarsPath = path.join(ROOT, '.dev.vars');
    let existing = '';
    try { existing = fs.readFileSync(devVarsPath, 'utf8'); } catch { /* first run */ }
    const hasSession = /^\s*SESSION_SECRET\s*=\s*\S+/m.test(existing);
    const updates = { OWNER_CREDENTIAL: credential };
    // 已有会话密钥就保留，避免每次改密都把本地登录态全部失效；不存在才生成。
    if (!hasSession || args.has('--rotate-session')) {
      updates.SESSION_SECRET = crypto.randomBytes(32).toString('base64url');
    }
    fs.writeFileSync(devVarsPath, upsertVars(existing, updates), 'utf8');
    console.log(`已写入 ${devVarsPath}`);
    console.log('本地启动：pnpm build && pnpm local（若已在运行请重启）');
    return;
  }

  console.error('# 以下两行包含密钥，不要粘贴到聊天或提交到仓库。');
  console.error('# 部署时分别写入 Worker secret：OWNER_CREDENTIAL 与 SESSION_SECRET（每次运行都会生成新的 SESSION_SECRET，使旧会话失效）。');
  console.log(`OWNER_CREDENTIAL=${credential}`);
  console.log(`SESSION_SECRET=${crypto.randomBytes(32).toString('base64url')}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

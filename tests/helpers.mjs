// 测试共用：起一个真实的 MCP 子进程，按 JSON-RPC 收发，用完必须 close()。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');

export function startServer(env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MACHINE_ROOT: undefined, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const received = [];
  let buffer = '';
  let nextId = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      received.push(line);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter(msg); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => { /* 服务日志不进测试输出 */ });

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('请求超时：' + method));
    }, 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const call = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
  const sendRaw = (text) => child.stdin.write(text + '\n');
  const close = () => new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(); return; }
    child.once('exit', resolve);
    child.kill();
  });

  return { child, request, call, sendRaw, close, received };
}

export function asJson(result) {
  if (result.isError) throw new Error('工具报错：' + result.content[0].text);
  return JSON.parse(result.content[0].text);
}

export const textOf = (result) => result.content[0].text;

/** 等第 index 条原始响应行出现（用于发原始文本后校验错误码）。 */
export async function lineAt(srv, index, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (srv.received.length > index) return JSON.parse(srv.received[index]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等不到第 ' + index + ' 条响应');
}

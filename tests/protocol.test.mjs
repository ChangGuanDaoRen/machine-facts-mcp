// 协议边界：通知不回包、未知方法、id 类型、stdout 只出 JSON-RPC、异常不退出。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, lineAt } from './helpers.mjs';

const SERVER = new URL('../server.mjs', import.meta.url);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-proto-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  fs.writeFileSync(path.join(root, 'references', 'core.md'), '# core — 协议测试（复核：2026-01-01）\n', 'utf8');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(async () => {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, srv };
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

test('通知一律不回包：initialized / cancelled / 未知通知 / 坏消息但无 id', async (t) => {
  const { srv } = setup(t);
  const before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }));
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'tools/unknown-notification' }));
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }));
  await settle();
  assert.equal(srv.received.length, before, '通知产生了响应：' + srv.received.slice(before).join(' | '));

  // 但「看起来像通知的非法请求」必须报错（用 id: null）
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: '' }));
  const bad = await lineAt(srv, before);
  assert.equal(bad.error.code, -32600);
  assert.equal(bad.id, null);
});

test('未知方法：带 id 回 -32601，不带 id 不回包', async (t) => {
  const { srv } = setup(t);
  const before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'nope/nothing' }));
  const res = await lineAt(srv, before);
  assert.equal(res.error.code, -32601);
  assert.equal(res.id, 'abc');

  const before2 = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'nope/nothing' }));
  await settle();
  assert.equal(srv.received.length, before2);
});

test('id 类型：字符串、数字、null 原样回；对象 id 判非法', async (t) => {
  const { srv } = setup(t);
  for (const id of ['s-1', 42, null]) {
    const before = srv.received.length;
    srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }));
    const res = await lineAt(srv, before);
    assert.deepEqual(res, { jsonrpc: '2.0', id, result: {} });
  }
  const before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: { bad: 1 }, method: 'ping' }));
  const bad = await lineAt(srv, before);
  assert.equal(bad.error.code, -32600);
  assert.equal(bad.id, null);
});

test('stdout 只有 JSON-RPC：所有输出行都能 JSON.parse 且有 jsonrpc 字段', async (t) => {
  const { srv } = setup(t);
  await srv.request('initialize', { protocolVersion: '2025-11-25' });
  await srv.request('tools/list', {});
  await srv.call('machine_sections', {});
  await srv.call('machine_get', { section: 'core' });
  await srv.call('machine_append', { section: 'core', fact: 'stdout 检查', source: 'test', kind: 'measured' });
  srv.sendRaw('{broken');
  await settle(200);
  assert.ok(srv.received.length >= 6);
  for (const line of srv.received) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0', '非 JSON-RPC 行：' + line);
  }
});

test('工具执行异常不会让服务退出，后续请求照常', async (t) => {
  const { root, srv } = setup(t);
  // 把 core.md 变成一个目录：读取必然失败
  fs.rmSync(path.join(root, 'references', 'core.md'));
  fs.mkdirSync(path.join(root, 'references', 'core.md'));
  const res = await srv.call('machine_get', { section: 'core' });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /不是普通文件|无法/);
  assert.equal(srv.child.exitCode, null, '服务退出了');
  const ok = await srv.request('ping');
  assert.deepEqual(ok.result, {});
});

test('并发请求乱序完成：每个 id 都拿到自己的响应', async (t) => {
  const { root, srv } = setup(t);
  fs.writeFileSync(path.join(root, 'references', 'tools.md'), '# tools\n' + '- 关键词行\n'.repeat(50), 'utf8');
  const jobs = [];
  for (let i = 0; i < 20; i += 1) {
    jobs.push(i % 2 === 0 ? srv.request('ping') : srv.request('tools/call', { name: 'machine_search', arguments: { query: '关键词' } }));
  }
  const replies = await Promise.all(jobs);
  assert.equal(replies.length, 20);
  for (const r of replies) {
    assert.ok('result' in r, '缺 result：' + JSON.stringify(r));
  }
});

test('超大单行输入不会打崩服务', async (t) => {
  const { srv } = setup(t);
  const huge = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping', params: { pad: 'x'.repeat(200000) } });
  srv.sendRaw(huge);
  await settle(300);
  const ok = await srv.request('ping');
  assert.deepEqual(ok.result, {});
});

test('配置非法时以退出码 2 退出，错误走 stderr', async () => {
  const child = spawn(process.execPath, [fileURLToPath(SERVER)], {
    env: { ...process.env, MACHINE_STALE_DAYS: 'abc' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 2);
  assert.equal(stdout, '', 'stdout 不该有内容');
  assert.match(stderr, /配置错误/);
});

test('initialize 保持 Pi 兼容：旧协议版本被接受，未知版本回落到最新', async (t) => {
  const { srv } = setup(t);
  const old = (await srv.request('initialize', { protocolVersion: '2024-11-05' })).result;
  assert.equal(old.protocolVersion, '2024-11-05');
  const unknown = (await srv.request('initialize', { protocolVersion: '1999-01-01' })).result;
  assert.equal(unknown.protocolVersion, '2025-11-25');
  assert.equal(unknown.capabilities.tools.listChanged, false);
});

test('stdio：单条消息超上限被拒绝，不进 JSON.parse，服务不退出', async (t) => {
  const { srv } = setup(t);
  const before = srv.received.length;
  const huge = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"' + 'x'.repeat(300 * 1024) + '"}}';
  assert.ok(Buffer.byteLength(huge) > 256 * 1024);
  srv.sendRaw(huge);
  const res = await lineAt(srv, before);
  assert.equal(res.error.code, -32600);
  assert.equal(res.id, null);
  assert.match(res.error.message, /上限/);
  assert.equal(res.error.message.includes('C:'), false, '错误信息里出现路径');
  assert.equal(srv.child.exitCode, null, '服务退出了');
  const ok = await srv.request('ping');
  assert.deepEqual(ok.result, {});
  // 正常大小的消息照旧
  const tools = await srv.request('tools/list', {});
  assert.equal(tools.result.tools.length, 6);
});

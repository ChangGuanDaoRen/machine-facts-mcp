// 端到端：真实 MCP 子进程通信（stdio），覆盖握手、工具、校验、搜索截断、CRLF、脱敏。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer, asJson, textOf, lineAt } from './helpers.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-server-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(async () => {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, ref: path.join(root, 'references'), srv };
}

test('握手：协议版本协商、服务标识、instructions 用换行分隔', async (t) => {
  const { srv } = setup(t);
  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.equal(res.protocolVersion, '2025-06-18');
  assert.equal(res.serverInfo.name, 'machine-facts');
  assert.equal(res.serverInfo.version, '1.3.3');
  assert.ok(res.instructions.includes('\n'));
  assert.ok(res.instructions.includes('machine_search'));
});

test('tools/list：六个工具、注解、outputSchema', async (t) => {
  const { srv } = setup(t);
  const tools = (await srv.request('tools/list', {})).result.tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), ['machine_append', 'machine_get', 'machine_init', 'machine_rules', 'machine_search', 'machine_sections']);
  for (const tool of tools) {
    assert.equal(tool.outputSchema.type, 'object');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
  }
  const readOnly = Object.fromEntries(tools.map((x) => [x.name, x.annotations.readOnlyHint]));
  assert.deepEqual(readOnly, {
    machine_sections: true, machine_get: true, machine_search: true, machine_append: false, machine_init: false, machine_rules: true,
  });
});

test('machine_init：只补缺失，幂等，不覆盖已有内容', async (t) => {
  const { ref, srv } = setup(t);
  fs.writeFileSync(path.join(ref, 'core.md'), '# core — 手写的（复核：2026-01-01）\n\n原有内容\n', 'utf8');

  const first = asJson(await srv.call('machine_init', {}));
  assert.equal(first.skipped.includes('core'), true);
  assert.equal(first.created.length, 6);
  const original = fs.readFileSync(path.join(ref, 'core.md'), 'utf8');
  assert.ok(original.includes('原有内容'));

  const second = asJson(await srv.call('machine_init', {}));
  assert.equal(second.created.length, 0);
  assert.equal(second.skipped.length, 7);

  const subset = asJson(await srv.call('machine_init', { sections: ['core', 'tools'] }));
  assert.deepEqual(subset.failed, []);
  assert.deepEqual(subset.skipped.sort(), ['core', 'tools']);
});

test('machine_sections：区分 modified 与 verified，未复核标 unverified，过期进 stale', async (t) => {
  const { ref, srv } = setup(t);
  fs.writeFileSync(path.join(ref, 'core.md'), '# core — 机型（复核：2020-01-01）\n', 'utf8');
  fs.writeFileSync(path.join(ref, 'tools.md'), '# tools — 工具\n- 2026-12-13 [measured] 一条（来源：x）\n', 'utf8');
  fs.writeFileSync(path.join(ref, 'network.md'), '# network — 网络（复核：2026-02-30）\n', 'utf8');

  const status = asJson(await srv.call('machine_sections', {}));
  const byName = Object.fromEntries(status.sections.map((s) => [s.section, s]));

  assert.equal(byName.core.stale, true);
  assert.equal(byName.core.verified, '2020-01-01');
  assert.ok(byName.core.ageDays > 300);
  assert.match(byName.core.modified, /^\d{4}-\d{2}-\d{2}T/);
  assert.notEqual(byName.core.modified.slice(0, 10), byName.core.verified);

  assert.equal(byName.tools.verified, null);
  assert.equal(byName.tools.unverified, true);
  assert.equal(byName.tools.verifiedStatus, 'missing');

  assert.equal(byName.network.verifiedStatus, 'invalid');
  assert.equal(byName.network.verified, null);

  assert.equal(byName.accounts.missing, true);
  assert.deepEqual(status.stale, ['core']);
  assert.deepEqual(status.unverified, ['tools', 'network']);
  assert.equal(status.staleDays, 30);
});

test('MACHINE_STALE_DAYS 影响 stale 判定', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-stale-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  const day = new Date(Date.now() - 5 * 86400000);
  const stamp = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
  fs.writeFileSync(path.join(root, 'references', 'core.md'), `# core（复核：${stamp}）\n`, 'utf8');
  const srv = startServer({ MACHINE_ROOT: root, MACHINE_STALE_DAYS: '3' });
  t.after(async () => { await srv.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const status = asJson(await srv.call('machine_sections', {}));
  assert.deepEqual(status.stale, ['core']);
});

test('machine_append：写入格式正确，且不刷新整节复核日期', async (t) => {
  const { ref, srv } = setup(t);
  fs.writeFileSync(path.join(ref, 'core.md'), '# core — 机型（复核：2026-01-01）\n\n| 项 | 值 |\n', 'utf8');

  const res = asJson(await srv.call('machine_append', {
    section: 'core', fact: 'Node 版本 26.4', source: 'node --version', kind: 'measured',
  }));
  assert.equal(res.appended, true);
  assert.equal(res.already_exists, false);
  assert.equal(res.verified, '2026-01-01');
  assert.equal(res.verifiedStatus, 'ok');

  const text = fs.readFileSync(path.join(ref, 'core.md'), 'utf8');
  assert.ok(text.includes('- ' + new Date().toISOString().slice(0, 10) + ' [measured] Node 版本 26.4（来源：node --version）'));
  assert.ok(text.startsWith('# core — 机型（复核：2026-01-01）'));
});

test('machine_append：重复追加返回 already_exists 且不写入', async (t) => {
  const { ref, srv } = setup(t);
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core\n', 'utf8');
  const args = { section: 'core', fact: '同一条', source: '同一来源', kind: 'measured' };
  const first = asJson(await srv.call('machine_append', args));
  assert.equal(first.appended, true);
  const sizeAfterFirst = fs.statSync(file).size;
  const second = asJson(await srv.call('machine_append', args));
  assert.equal(second.already_exists, true);
  assert.equal(second.appended, false);
  assert.equal(fs.statSync(file).size, sizeAfterFirst);
});

test('machine_append：非法参数返回 isError，且不落盘', async (t) => {
  const { ref, srv } = setup(t);
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  const cases = [
    [{ section: 'core', fact: 'a\nb', source: 's' }, /换行/],
    [{ section: 'core', fact: 'a', source: '  ' }, /不能为空/],
    [{ section: 'core', fact: 'a' }, /source/],
    [{ section: 'nope', fact: 'a', source: 's' }, /未知小节/],
    [{ section: 'core', fact: 'a', source: 's', kind: 'speculation' }, /kind/],
    [{ section: 'core', fact: { nested: true }, source: 's' }, /字符串/],
  ];
  for (const [args, pattern] of cases) {
    const res = await srv.call('machine_append', args);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.match(textOf(res), pattern);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('CRLF 文件：追加后仍保持 CRLF，不混入裸 LF', async (t) => {
  const { ref, srv } = setup(t);
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core — 机型（复核：2026-01-01）\r\n\r\n| 项 | 值 |\r\n', 'utf8');
  await srv.call('machine_append', { section: 'core', fact: 'CRLF 行', source: 'test', kind: 'measured' });
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('[measured] CRLF 行'));
  assert.equal(/(^|[^\r])\n/.test(text), false, '出现了裸 LF');
});

test('machine_search：hits 为总数，returned 受限，truncated 标记', async (t) => {
  const { ref, srv } = setup(t);
  const lines = ['# search — 测试'];
  for (let i = 0; i < 60; i += 1) lines.push('- 命中关键词 ' + i);
  fs.writeFileSync(path.join(ref, 'core.md'), lines.join('\n'), 'utf8');

  const res = asJson(await srv.call('machine_search', { query: '命中关键词' }));
  assert.equal(res.hits, 60);
  assert.equal(res.returned, 40);
  assert.equal(res.truncated, true);
  assert.equal(res.results.length, 40);
  assert.equal(res.results[0].section, 'core');
  assert.ok(res.results[0].context.includes('命中关键词'));

  const limited = asJson(await srv.call('machine_search', { query: '关键词 1', section: 'core', context: 0 }));
  assert.equal(limited.truncated, limited.hits > limited.returned);
});

test('machine_search：非法 context、未知小节、空查询都报错', async (t) => {
  const { ref, srv } = setup(t);
  fs.writeFileSync(path.join(ref, 'core.md'), '# core\n- 一行内容\n', 'utf8');

  const badContext = await srv.call('machine_search', { query: '内容', context: 9 });
  assert.equal(badContext.isError, true);
  assert.match(textOf(badContext), /0–5/);

  const badSection = await srv.call('machine_search', { query: '内容', section: 'nope' });
  assert.equal(badSection.isError, true);
  assert.match(textOf(badSection), /未知小节/);

  const emptyQuery = await srv.call('machine_search', { query: '   ' });
  assert.equal(emptyQuery.isError, true);
});

test('machine_get：缺节报错并提示 machine_init', async (t) => {
  const { srv } = setup(t);
  const res = await srv.call('machine_get', { section: 'core' });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /machine_init/);
});

test('JSON-RPC：坏 JSON、null、缺 method、未知方法', async (t) => {
  const { srv } = setup(t);

  let before = srv.received.length;
  srv.sendRaw('{not json}');
  const parseErr = await lineAt(srv, before);
  assert.equal(parseErr.error.code, -32700);
  assert.equal(parseErr.id, null);

  before = srv.received.length;
  srv.sendRaw('null');
  assert.equal((await lineAt(srv, before)).error.code, -32600);

  before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 9001 }));
  const noMethod = await lineAt(srv, before);
  assert.equal(noMethod.error.code, -32600);
  assert.equal(noMethod.id, 9001);

  before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '1.0', id: 9002, method: 'tools/list' }));
  assert.equal((await lineAt(srv, before)).error.code, -32600);

  before = srv.received.length;
  srv.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 9003, method: 'nope/nothing' }));
  assert.equal((await lineAt(srv, before)).error.code, -32601);

  const noParams = await srv.request('tools/list');
  assert.equal(noParams.result.tools.length, 6, '缺 params 时 tools/list 应正常');
});

test('未知工具与非法 arguments 返回 isError / -32602', async (t) => {
  const { srv } = setup(t);
  const unknown = await srv.call('machine_nope', {});
  assert.equal(unknown.isError, true);

  const badArgs = await srv.request('tools/call', { name: 'machine_get', arguments: 'string' });
  assert.equal(badArgs.error.code, -32602);
});

test('响应里不出现数据目录绝对路径', async (t) => {
  const { root, ref, srv } = setup(t);
  fs.writeFileSync(path.join(ref, 'core.md'), '# core\n', 'utf8');
  await srv.call('machine_append', { section: 'core', fact: '脱敏检查', source: 'test' });
  await srv.call('machine_search', { query: '脱敏' });
  await srv.call('machine_sections', {});
  await srv.call('machine_init', {});
  const leaks = srv.received.filter((line) => line.includes(root) || line.includes(ref));
  assert.deepEqual(leaks, []);
});

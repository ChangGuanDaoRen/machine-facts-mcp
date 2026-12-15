// RULES.md 注入：initialize 的 instructions、machine_rules 工具、现读磁盘、缺文件回退。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer, asJson, textOf } from './helpers.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rules-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(async () => {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, srv };
}

test('没有 RULES.md 时：machine_rules 报 rules_unavailable 且不带路径，instructions 回退为用法', async (t) => {
  const { srv } = setup(t);
  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.includes('machine_search'));
  const r = await srv.call('machine_rules', {});
  assert.equal(r.isError, true);
  assert.ok(textOf(r).includes('不存在'));
  assert.equal(textOf(r).includes(path.sep + 'references'), false);
});

test('有 RULES.md 时：instructions = 正文 + 分隔线 + 用法，machine_rules 返回原文与字节数', async (t) => {
  const { root, srv } = setup(t);
  const text = '# 全局规则\n- 第一条\n- 第二条';
  fs.writeFileSync(path.join(root, 'RULES.md'), text, 'utf8');

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.startsWith(text + '\n\n---\n\n'));
  assert.ok(res.instructions.includes('machine_search'));

  const r = asJson(await srv.call('machine_rules', {}));
  assert.equal(r.text, text);
  assert.equal(r.bytes, Buffer.byteLength(text));
  assert.equal(typeof r.modified, 'string');
});

test('改 RULES.md 立即生效（现读磁盘，不缓存）', async (t) => {
  const { root, srv } = setup(t);
  const file = path.join(root, 'RULES.md');
  fs.writeFileSync(file, '旧规则', 'utf8');
  assert.equal(asJson(await srv.call('machine_rules', {})).text, '旧规则');

  fs.writeFileSync(file, '旧规则\n新规则', 'utf8');
  const r = asJson(await srv.call('machine_rules', {}));
  assert.ok(r.text.includes('新规则'));
  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.startsWith('旧规则\n新规则'));
});

test('tools/list 里 machine_rules 是只读工具', async (t) => {
  const { srv } = setup(t);
  const tools = (await srv.request('tools/list', {})).result.tools;
  const tool = tools.find((x) => x.name === 'machine_rules');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
});

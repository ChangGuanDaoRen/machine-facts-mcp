// 架构重构（2026-12-16）：machine-facts 不再管理 RULES.md 或下发全局规则；
// 规则资产迁到 agent-rules 文件，这里只验证服务与规则的职责已剥离。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, asJson, textOf } from './helpers.mjs';
import { resolveConfig, INSTRUCTIONS, makeContext, buildTools } from '../server.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(new URL('../server.mjs', import.meta.url)));

function makeRoot(t, tag = 'rules-stripped') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-' + tag + '-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function setup(t, tag) {
  const root = makeRoot(t, tag);
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  return { root, srv };
}

test('RULES.md 已从仓库移除，且配置不再包含 rulesFile', () => {
  assert.equal(fs.existsSync(path.join(SERVER_DIR, 'RULES.md')), false);
  const config = resolveConfig({ MACHINE_ROOT: 'C:/tmp/machine-facts-test-root' });
  assert.equal('rulesFile' in config, false);
  assert.equal(JSON.stringify(config).includes('RULES'), false);
});

test('initialize.instructions 只含服务自述：即使根目录有 RULES.md 也不注入其正文', async (t) => {
  const { root, srv } = setup(t, 'instr');
  fs.writeFileSync(path.join(root, 'RULES.md'), '# 外部规则正文\n- 不应下发', 'utf8');
  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.equal(res.instructions, INSTRUCTIONS);
  assert.match(res.instructions, /machine-facts/);
  assert.match(res.instructions, /machine_sections/);
  assert.match(res.instructions, /machine_append/);
  assert.match(res.instructions, /不支持/);
  assert.equal(res.instructions.includes('外部规则正文'), false);
  assert.equal(res.instructions.includes('RULES.md'), false);
  assert.equal(typeof makeContext, 'function');
});

test('tools/list 不含 machine_rules；调用返回未知工具错误且不影响其他工具', async (t) => {
  const { root, srv } = setup(t, 'notool');
  const tools = (await srv.request('tools/list', {})).result.tools;
  assert.equal(tools.length, 5);
  assert.equal(tools.some((tool) => tool.name === 'machine_rules'), false);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['machine_append', 'machine_get', 'machine_init', 'machine_search', 'machine_sections']);

  const call = await srv.call('machine_rules', {});
  assert.equal(call.isError, true);
  assert.match(textOf(call), /未知工具/);

  const built = buildTools(makeContext(resolveConfig({ MACHINE_ROOT: root })));
  assert.equal(built.some((tool) => tool.name === 'machine_rules'), false);
  const init = asJson(await srv.call('machine_init', {}));
  assert.equal(init.created.length, 7);
});

test('RULES.md 存在与否不改变服务自述与工具结果（无规则注入、无动态读取）', async (t) => {
  const { root, srv } = setup(t, 'dynamic');
  const before = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  fs.writeFileSync(path.join(root, 'RULES.md'), '# 第一版', 'utf8');
  const mid = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  fs.writeFileSync(path.join(root, 'RULES.md'), '# 第二版', 'utf8');
  const after = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.equal(before.instructions, mid.instructions);
  assert.equal(mid.instructions, after.instructions);
  assert.equal(after.instructions.includes('第一版'), false);
  assert.equal(after.instructions.includes('第二版'), false);

  const sections = asJson(await srv.call('machine_sections', {}));
  assert.equal(Array.isArray(sections.sections), true);
});

test('事实工具与锁/复核机制仍在：初始化、追加、搜索与 machine_sections 状态', async (t) => {
  const { srv } = setup(t, 'facts');
  const created = asJson(await srv.call('machine_init', {}));
  assert.equal(created.created.length, 7);
  const appended = asJson(await srv.call('machine_append', {
    section: 'core', fact: '规则剥离后事实仍可追加', source: 'rules.test.mjs', kind: 'measured',
  }));
  assert.equal(appended.appended, true);
  assert.equal(appended.verifiedStatus, 'missing');
  const found = asJson(await srv.call('machine_search', { query: '规则剥离' }));
  assert.equal(found.hits, 1);
  const list = asJson(await srv.call('machine_sections', {}));
  assert.equal(list.sections.length, 7);
});

// RULES.md 注入：initialize 的 instructions、machine_rules 工具、现读磁盘、缺失/空/不可读、安全边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, asJson, textOf } from './helpers.mjs';
import {
  resolveConfig, readRules, instructionsWithRules, toolRules, makeContext, ToolError,
} from '../server.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(new URL('../server.mjs', import.meta.url)));

function makeRoot(t, tag = 'rules') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-' + tag + '-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function startWithRoot(t, root) {
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  return srv;
}

function setup(t, tag = 'rules') {
  const root = makeRoot(t, tag);
  const srv = startWithRoot(t, root);
  return { root, srv };
}

function writeRules(root, text) {
  const file = path.join(root, 'RULES.md');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function ruleConfig(root) {
  return resolveConfig({ MACHINE_ROOT: root });
}

function assertNoPath(text, root) {
  assert.equal(String(text).includes(root), false, '出现了临时根目录路径：' + text);
  assert.equal(/[A-Za-z]:[\\/]/.test(String(text)), false, '出现了盘符绝对路径：' + text);
}

/** 建符号链接（Windows 用目录 junction，因为 mklink /J 不需要管理员权限）。 */
function tryRulesSymlink(root) {
  const targetDir = path.join(root, 'outside-rules');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'RULES.md'), '# 外部规则\n不应被读到', 'utf8');
  const link = path.join(root, 'RULES.md');
  try {
    if (process.platform === 'win32') {
      execFileSync('cmd', ['/c', 'mklink', '/J', link, targetDir], { stdio: 'pipe' });
    } else {
      fs.symlinkSync(path.join(targetDir, 'RULES.md'), link);
    }
    return fs.lstatSync(link).isSymbolicLink();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ 缺失 / 空 / 正常 */

test('没有 RULES.md 时：服务正常初始化，instructions 显式警告规则未加载，machine_rules 报结构化错误且不带路径', async (t) => {
  const { root, srv } = setup(t, 'missing');
  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.includes('machine_search'), '仍应带本服务用法');
  assert.ok(res.instructions.includes('全局规则（RULES.md）未能加载'));
  assert.ok(res.instructions.includes('不要宣称'));
  assert.ok(res.instructions.includes('machine_rules'));
  assertNoPath(res.instructions, root);

  const r = await srv.call('machine_rules', {});
  assert.equal(r.isError, true);
  assert.ok(textOf(r).includes('不存在'));
  assert.equal(r.structuredContent?.error?.code, 'rules_unavailable');
  assert.equal(r.structuredContent?.error?.reason, 'not_found');
  assertNoPath(textOf(r), root);
  assertNoPath(JSON.stringify(r), root);

  // 缺失规则不影响服务的其它工具
  const tools = (await srv.request('tools/list', {})).result.tools;
  assert.equal(tools.length, 6);
  assert.deepEqual((await srv.request('ping')).result, {});
});

test('RULES.md 为空（含 BOM/空白）时：不伪装成功，错误分类为 rules_empty，instructions 显式警告', async (t) => {
  const { root, srv } = setup(t, 'empty');
  writeRules(root, '\uFEFF  \r\n\t\r\n');

  const r = await srv.call('machine_rules', {});
  assert.equal(r.isError, true);
  assert.ok(textOf(r).includes('空的'));
  assert.equal(r.structuredContent?.error?.code, 'rules_unavailable');
  assert.equal(r.structuredContent?.error?.reason, 'rules_empty');
  assertNoPath(textOf(r), root);

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.includes('全局规则（RULES.md）未能加载'));
  assert.ok(res.instructions.includes('rules_empty'));
  assert.ok(res.instructions.includes('不要宣称'));
  assertNoPath(res.instructions, root);
});

test('RULES.md 正常读取：instructions 正文 + 分隔线 + 用法，machine_rules 的 text/bytes/modified 自洽且来自同一文件', async (t) => {
  const { root, srv } = setup(t, 'normal');
  const file = writeRules(root, '\uFEFF# 全局规则\r\n- 第一条\r\n- 第二条\r\n');
  const expectedText = '# 全局规则\r\n- 第一条\r\n- 第二条';
  const stamp = new Date(2026, 3, 6, 7, 8, 9);
  fs.utimesSync(file, stamp, stamp);

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.startsWith(expectedText + '\n\n---\n\n'));
  assert.ok(res.instructions.includes('machine_search'));

  const raw = await srv.call('machine_rules', {});
  const r = asJson(raw);
  assert.equal(r.text, expectedText);
  assert.equal(r.bytes, Buffer.byteLength(expectedText, 'utf8'));
  assert.equal(r.modified, '2026-04-06 07:08:09');
  assertNoPath(textOf(raw), root);
  assert.deepEqual(raw.structuredContent, r, '文本与 structuredContent 应一致');

  const direct = readRules(ruleConfig(root));
  assert.deepEqual(direct, { ok: true, text: expectedText, bytes: Buffer.byteLength(expectedText, 'utf8'), modified: '2026-04-06 07:08:09' });
});

test('改 RULES.md 立即生效（现读磁盘，不缓存），且新正文/字节数/修改时间一起更新', async (t) => {
  const { root, srv } = setup(t, 'dynamic');
  const file = writeRules(root, '旧规则');
  const first = asJson(await srv.call('machine_rules', {}));
  assert.equal(first.text, '旧规则');

  const newer = '旧规则\n新规则\n- 第三行';
  fs.writeFileSync(file, newer, 'utf8');
  const second = asJson(await srv.call('machine_rules', {}));
  assert.equal(second.text, newer);
  assert.equal(second.bytes, Buffer.byteLength(newer, 'utf8'));
  assert.notEqual(second.modified, '');

  const direct = readRules(ruleConfig(root));
  assert.equal(direct.ok, true);
  assert.equal(direct.text, newer);
  assert.equal(direct.bytes, Buffer.byteLength(newer, 'utf8'));
  assert.equal(typeof direct.modified, 'string');

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.startsWith(newer + '\n\n---\n\n'));
  assert.ok(res.instructions.includes('machine_search'));
});

/* ------------------------------------------------------------ 文件安全边界 */

test('RULES.md 是符号链接/junction：一律拒绝，不跟随、不泄露路径，instructions 显式警告', async (t) => {
  const { root, srv } = setup(t, 'symlink');
  if (!tryRulesSymlink(root)) {
    t.skip('当前账户无建 junction/符号链接权限，RULES.md 链接拒绝未实测');
    return;
  }

  const direct = readRules(ruleConfig(root));
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'symlink_rejected');
  assert.match(direct.error, /符号链接|junction/);
  assertNoPath(direct.error, root);

  const r = await srv.call('machine_rules', {});
  assert.equal(r.isError, true);
  assert.match(textOf(r), /符号链接|junction/);
  assert.equal(r.structuredContent?.error?.code, 'rules_unavailable');
  assert.equal(r.structuredContent?.error?.reason, 'symlink_rejected');
  assertNoPath(textOf(r), root);
  assertNoPath(JSON.stringify(r), root);

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.includes('全局规则（RULES.md）未能加载'));
  assert.ok(res.instructions.includes('symlink_rejected'));
  assert.equal(res.instructions.includes('外部规则'), false, '跟随链接读到了目标内容');
  assertNoPath(res.instructions, root);
});

test('RULES.md 不是普通文件（目录）：拒绝读取，分类为 not_a_file，instructions 显式警告', async (t) => {
  const { root, srv } = setup(t, 'notfile');
  fs.mkdirSync(path.join(root, 'RULES.md'));

  const direct = readRules(ruleConfig(root));
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'not_a_file');
  assert.match(direct.error, /不是普通文件/);
  assertNoPath(direct.error, root);

  const r = await srv.call('machine_rules', {});
  assert.equal(r.isError, true);
  assert.match(textOf(r), /不是普通文件/);
  assert.equal(r.structuredContent?.error?.reason, 'not_a_file');
  assertNoPath(textOf(r), root);

  const res = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(res.instructions.includes('全局规则（RULES.md）未能加载'));
  assert.ok(res.instructions.includes('not_a_file'));
  assertNoPath(res.instructions, root);
});

test('RULES.md 不可读（确定性注入 EACCES）：分类为 unreadable，区别于缺失，不返回正文，路径不泄露', async (t) => {
  const root = makeRoot(t, 'unreadable');
  const file = writeRules(root, '不可读的规则正文');
  const config = ruleConfig(root);
  const originalOpen = fs.openSync;
  fs.openSync = function patchedOpen(target, ...rest) {
    if (path.basename(String(target)) === 'RULES.md') {
      const error = new Error('模拟不可读');
      error.code = 'EACCES';
      throw error;
    }
    return originalOpen.call(fs, target, ...rest);
  };
  let direct;
  let instr;
  let thrown;
  try {
    direct = readRules(config);
    instr = instructionsWithRules(config);
    try { toolRules({}, makeContext(config)); } catch (error) { thrown = error; }
  } finally {
    fs.openSync = originalOpen;
  }

  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'unreadable');
  assert.match(direct.error, /不可读/);
  assert.match(direct.error, /EACCES/);
  assert.equal(direct.text, undefined);
  assert.equal(direct.bytes, undefined);
  assert.equal(direct.modified, undefined);
  assertNoPath(direct.error, root);

  assert.ok(thrown instanceof ToolError);
  assert.equal(thrown.code, 'rules_unavailable');
  assert.equal(thrown.details?.reason, 'unreadable');
  assertNoPath(thrown.message, root);

  assert.ok(instr.includes('全局规则（RULES.md）未能加载'));
  assert.ok(instr.includes('unreadable'));
  assert.ok(instr.includes('不要宣称'));
  assert.equal(instr.includes('不可读的规则正文'), false, '不可读时仍把旧正文塞进了 instructions');
  assertNoPath(instr, root);
  assert.equal(fs.existsSync(file), true);
});

test('读取复核失败（第二次 fstat 报错）：不返回正文，分类为 unreadable，fd 已关闭', (t) => {
  const root = makeRoot(t, 'rules-fstat');
  const file = writeRules(root, '# 规则\n- 正文');
  const config = ruleConfig(root);
  const originalFstat = fs.fstatSync;
  let calls = 0;
  fs.fstatSync = function patchedFstat(fd, ...rest) {
    calls += 1;
    if (calls === 1) return originalFstat.call(fs, fd, ...rest);
    const error = new Error('模拟 fstat 失败');
    error.code = 'EIO';
    throw error;
  };
  let result = null;
  try {
    result = readRules(config);
  } finally {
    fs.fstatSync = originalFstat;
  }
  assert.equal(calls, 2, '注入没生效：没有做读后复核');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unreadable');
  assert.match(result.error, /EIO/);
  assert.equal(result.text, undefined);
  assert.equal(result.bytes, undefined);
  assert.equal(result.modified, undefined);
  assertNoPath(result.error, root);
  // 句柄已关闭：Windows 上有遗留句柄时改名会失败
  fs.renameSync(file, file + '.moved');
});

test('读取期间文件被改写：返回 content_changed，不返回可能不完整的正文/字节数/时间', (t) => {
  const root = makeRoot(t, 'rules-race');
  const file = writeRules(root, '# 旧规则\n- 原文');
  const config = ruleConfig(root);
  const originalFstat = fs.fstatSync;
  let calls = 0;
  fs.fstatSync = function patchedFstat(fd, ...rest) {
    const stat = originalFstat.call(fs, fd, ...rest);
    calls += 1;
    if (calls === 1) fs.appendFileSync(file, '\n- 读取过程中追加的一段完整新规则');
    return stat;
  };
  let result = null;
  try {
    result = readRules(config);
  } finally {
    fs.fstatSync = originalFstat;
  }
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'content_changed');
  assert.match(result.error, /读取过程中被改写/);
  assert.match(result.error, /本次不返回正文/);
  assert.equal(result.text, undefined);
  assert.equal(result.bytes, undefined);
  assert.equal(result.modified, undefined);
  assertNoPath(result.error, root);
  // 句柄已关闭
  fs.renameSync(file, file + '.moved');
});

/* ------------------------------------------------------------ 路径行为 */

test('RULES.md 位置：默认在 server.mjs 所在目录；MACHINE_ROOT 覆盖后只读新根目录，仓库 RULES.md 不自动生效', async (t) => {
  const def = resolveConfig({});
  assert.equal(path.resolve(def.rulesFile), path.resolve(SERVER_DIR, 'RULES.md'));

  const root = makeRoot(t, 'root');
  const cfg = resolveConfig({ MACHINE_ROOT: root });
  assert.equal(path.resolve(cfg.rulesFile), path.resolve(root, 'RULES.md'));
  assert.notEqual(path.resolve(cfg.rulesFile), path.resolve(def.rulesFile));

  const srv = startWithRoot(t, root);
  // 仓库本身有 RULES.md，但新根目录没有：必须是 not_found，而不是偷读仓库那份
  const init = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(init.instructions.includes('全局规则（RULES.md）未能加载'));
  assert.equal(init.instructions.includes('跨 Agent 全局行为规则'), false);
  assertNoPath(init.instructions, root);

  const missing = await srv.call('machine_rules', {});
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent?.error?.reason, 'not_found');
  assertNoPath(JSON.stringify(missing), root);

  writeRules(root, '# 新根目录规则\n- 只在 MACHINE_ROOT 下');
  const got = asJson(await srv.call('machine_rules', {}));
  assert.equal(got.text, '# 新根目录规则\n- 只在 MACHINE_ROOT 下');
  const init2 = (await srv.request('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(init2.instructions.startsWith('# 新根目录规则\n- 只在 MACHINE_ROOT 下\n\n---\n\n'));
  assert.equal(init2.instructions.includes('跨 Agent 全局行为规则'), false);
});

/* ------------------------------------------------------------ 只读 */

test('machine_rules 始终保持只读：注解、空参数 schema、调用不改文件/时间/目录', async (t) => {
  const { root, srv } = setup(t, 'readonly');
  const file = writeRules(root, '# 只读规则\n- 内容');
  const stamp = new Date(2026, 4, 5, 4, 3, 2);
  fs.utimesSync(file, stamp, stamp);
  const beforeContent = fs.readFileSync(file, 'utf8');
  const beforeMtime = fs.statSync(file).mtimeMs;
  const beforeEntries = fs.readdirSync(root).sort();

  const tools = (await srv.request('tools/list', {})).result.tools;
  const tool = tools.find((x) => x.name === 'machine_rules');
  assert.ok(tool);
  assert.deepEqual(tool.annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  assert.deepEqual(tool.inputSchema.properties, {});
  assert.equal(tool.inputSchema.additionalProperties, false);

  for (let i = 0; i < 3; i += 1) {
    const res = asJson(await srv.call('machine_rules', {}));
    assert.equal(res.text, '# 只读规则\n- 内容');
    assert.equal(res.bytes, Buffer.byteLength(res.text, 'utf8'));
    assert.equal(res.modified, '2026-05-05 04:03:02');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), beforeContent);
  assert.equal(fs.statSync(file).mtimeMs, beforeMtime);
  assert.deepEqual(fs.readdirSync(root).sort(), beforeEntries, '调用产生了额外文件或锁');
});

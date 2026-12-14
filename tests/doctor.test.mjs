// doctor：检查项、等级、退出码、误判防护。全部用临时数据目录，不碰真实数据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runDoctor } from '../doctor.mjs';

const DOCTOR = new URL('../doctor.mjs', import.meta.url);

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-doctor-'));
  const ref = path.join(root, 'references');
  fs.mkdirSync(ref, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, ref };
}

const write = (ref, name, text) => fs.writeFileSync(path.join(ref, name + '.md'), text, 'utf8');
const codes = (report) => report.results.map((r) => r.code);
const find = (report, code, section) => report.results.filter((r) => r.code === code && (section === undefined || r.section === section));

test('干净数据：状态 OK，只有 INFO 的 active_lock 之类，不算警告', (t) => {
  const { root, ref } = makeRoot(t);
  for (const name of ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects']) {
    write(ref, name, '# ' + name + ' — 说明（复核：' + new Date().toISOString().slice(0, 10) + '）\n\n| 项 | 值 |\n|---|---|\n| a | b |\n');
  }
  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(report.status, 'OK', JSON.stringify(report.results));
  assert.equal(report.counts.ERROR, 0);
  assert.equal(report.counts.WARN, 0);
});

test('缺节 / 空文件 / 未复核', (t) => {
  const { root, ref } = makeRoot(t);
  write(ref, 'core', '# core — 说明\n');
  write(ref, 'tools', '');
  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(find(report, 'missing').length, 5);
  assert.equal(find(report, 'empty', 'tools').length, 1);
  assert.equal(find(report, 'unverified', 'core').length, 1);
  assert.equal(report.status, 'WARN');
});

test('标题错 / 标题与文件名不一致 / 未来日期 / 非法日期', (t) => {
  const { root, ref } = makeRoot(t);
  write(ref, 'core', '这不是标题（复核：2026-01-01）\n');
  write(ref, 'tools', '# 工具链与包管理（复核：2026-01-01）\n');
  write(ref, 'network', '# network（复核：2099-01-01）\n');
  write(ref, 'pitfalls', '# pitfalls（复核：2026-02-30）\n');
  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(find(report, 'bad_title', 'core').length, 1);
  assert.equal(find(report, 'title_mismatch', 'tools').length, 1);
  assert.equal(find(report, 'future_date', 'network').length, 1);
  assert.equal(find(report, 'invalid_date', 'pitfalls').length, 1);
  assert.equal(report.status, 'ERROR');
});

test('普通 Markdown 表格、标题、段落不被误判', (t) => {
  const { root, ref } = makeRoot(t);
  write(ref, 'core', [
    '# core — 机型（复核：2026-12-01）',
    '',
    '## 二级标题',
    '',
    '| 路径 | 是什么 |',
    '|---|---|',
    '| `C:\\tools` | 工具目录 |',
    '| - 2026-01-01 | 表格里长得像事实的单元格 |',
    '',
    '- 普通列表项，不是事实行',
    '- [链接](https://example.com) 也不是',
    '',
    '普通段落，里面有 2026-01-01 这样的日期也不算事实行。',
  ].join('\n'));
  const report = runDoctor({ MACHINE_ROOT: root });
  const errors = report.results.filter((r) => r.level === 'ERROR');
  assert.deepEqual(errors, [], JSON.stringify(errors));
  assert.equal(find(report, 'bad_fact_line').length, 0);
  assert.equal(find(report, 'unknown_kind').length, 0);
  assert.equal(find(report, 'fact_without_source').length, 0);
});

test('重复事实 / 未知 kind / 格式异常的事实行', (t) => {
  const { root, ref } = makeRoot(t);
  write(ref, 'core', [
    '# core — 说明（复核：2026-12-01）',
    '',
    '- 2026-12-01 [measured] 同一件事（来源：命令）',
    '- 2026-12-01 [measured] 同一件事（来源：命令）',
    '- 2026-12-01 [guessed] 类别不对（来源：命令）',
    '- 2026-12-1 日期位数不对（来源：命令）',
    '- 没有日期的行（来源：命令）',
    '- 2026-12-01 [measured] 没写来源',
  ].join('\n'));
  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(find(report, 'duplicate', 'core').length, 1);
  assert.equal(find(report, 'unknown_kind', 'core').length, 1);
  assert.equal(find(report, 'bad_fact_line', 'core').length, 2);
  assert.equal(find(report, 'fact_without_source', 'core').length, 1);
});

test('异常大文件：先 stat 再决定读，超上限不读正文', (t) => {
  const { root, ref } = makeRoot(t);
  const big = path.join(ref, 'core.md');
  fs.writeFileSync(big, '# core\n' + 'x'.repeat(3 * 1024 * 1024));
  const report = runDoctor({ MACHINE_ROOT: root });
  const hit = find(report, 'too_large', 'core');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].level, 'ERROR');
  // 超上限时不读正文，但 doctor 仍会标出该节存在
  assert.equal(report.sections.find((s) => s.section === 'core').exists, true);
});

test('锁分类：active / stale / orphan / broken 各自报对，且一个都不删', (t) => {
  const { root, ref } = makeRoot(t);
  for (const name of ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects']) {
    write(ref, name, '# ' + name + '（复核：2026-12-01）\n');
  }
  const mk = (section, ownerJson) => {
    const dir = path.join(ref, '.' + section + '.lock');
    fs.mkdirSync(dir);
    if (ownerJson !== null) fs.writeFileSync(path.join(dir, 'owner.json'), ownerJson, 'utf8');
    return dir;
  };
  const activeLock = mk('core', JSON.stringify({ pid: process.pid, token: 'alive' }));
  const staleLock = mk('tools', JSON.stringify({ pid: 999999, token: 'dead' }));
  const orphanLock = mk('network', null);
  const invalidLock = mk('pitfalls', '{坏 json');
  fs.writeFileSync(path.join(ref, '.mcp.lock'), '我不是目录', 'utf8');
  fs.writeFileSync(path.join(ref, '.mf-tmp-9-dead.tmp'), 'x', 'utf8');
  fs.writeFileSync(path.join(staleLock, 'payload.tmp'), '半截', 'utf8');

  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(find(report, 'active_lock', 'core').length, 1);
  assert.equal(find(report, 'active_lock', 'core')[0].level, 'INFO');
  assert.equal(find(report, 'stale_lock', 'tools').length, 1);
  assert.equal(find(report, 'stale_lock', 'tools')[0].level, 'WARN');
  assert.equal(find(report, 'orphan_lock', 'network').length, 1);
  assert.equal(find(report, 'orphan_lock', 'pitfalls').length, 1);
  assert.equal(find(report, 'broken_lock', 'mcp').length, 1);
  assert.equal(find(report, 'broken_lock', 'mcp')[0].level, 'ERROR');
  assert.equal(find(report, 'tmp_in_lock', 'tools').length, 1);
  assert.equal(find(report, 'tmp_file').length, 1);
  // 报告里要写清楚「不会自动回收，要人工删」
  assert.match(find(report, 'stale_lock', 'tools')[0].message, /不会自动回收/);
  assert.match(find(report, 'stale_lock', 'tools')[0].message, /手工删除/);

  for (const dir of [activeLock, staleLock, orphanLock, invalidLock]) {
    assert.equal(fs.existsSync(dir), true, 'doctor 删了锁：' + dir);
  }
  assert.equal(fs.existsSync(path.join(ref, '.mcp.lock')), true);
  assert.equal(fs.existsSync(path.join(staleLock, 'payload.tmp')), true);
});

test('符号链接越界：报告为 ERROR', (t) => {
  const { root, ref } = makeRoot(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'core.md'), '# 外部\n');
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', path.join(ref, 'core.md'), outside], { stdio: 'pipe' });
  } catch {
    t.skip('当前账户无建 junction 权限');
    return;
  }
  const report = runDoctor({ MACHINE_ROOT: root });
  const hit = find(report, 'symlink', 'core');
  assert.equal(hit.length, 1);
  assert.match(hit[0].message, /数据目录之外/);
});

test('CLI：退出码 0 / 1 / 2 / 3 与输出', (t) => {
  const run = (env) => spawnSync(process.execPath, [DOCTOR.pathname.replace(/^\/([A-Za-z]:)/, '$1')], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  });
  const clean = makeRoot(t);
  for (const name of ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects']) {
    write(clean.ref, name, '# ' + name + '（复核：' + new Date().toISOString().slice(0, 10) + '）\n');
  }
  const ok = run({ MACHINE_ROOT: clean.root });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Status: OK/);
  assert.match(ok.stdout, /数据目录：/, 'doctor 应显示本机路径');

  const warn = makeRoot(t);
  write(warn.ref, 'core', '# core\n');
  assert.equal(run({ MACHINE_ROOT: warn.root }).status, 1);

  const err = makeRoot(t);
  write(err.ref, 'core', '# core（复核：2099-01-01）\n');
  assert.equal(run({ MACHINE_ROOT: err.root }).status, 2);

  assert.equal(run({ MACHINE_ROOT: clean.root, MACHINE_STALE_DAYS: 'abc' }).status, 3);
});

test('旧版残留与未知隐藏文件：只提示，不动', (t) => {
  const { root, ref } = makeRoot(t);
  for (const name of ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects']) {
    write(ref, name, '# ' + name + '（复核：' + new Date().toISOString().slice(0, 10) + '）\n');
  }
  const claim = path.join(ref, '.core.lock.claim-123-abcd');
  fs.mkdirSync(claim);
  fs.writeFileSync(path.join(ref, '.奇怪.txt'), 'x', 'utf8');
  const report = runDoctor({ MACHINE_ROOT: root });
  assert.equal(find(report, 'legacy_claim').length, 1);
  assert.equal(find(report, 'legacy_claim')[0].level, 'INFO');
  assert.equal(find(report, 'unknown_dotfile').length, 1);
  assert.equal(fs.existsSync(claim), true);
  assert.equal(fs.existsSync(path.join(ref, '.奇怪.txt')), true);
  assert.equal(report.status, 'OK');
});

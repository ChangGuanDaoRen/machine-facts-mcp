// 多进程并发：两个独立服务子进程同时写同一个小节 / 不同小节，验证不丢记录。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer, asJson } from './helpers.mjs';

async function appendWithRetry(srv, args, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    const res = await srv.call('machine_append', args);
    if (!res.isError) return asJson(res);
    if (!/正在被其它进程写入/.test(res.content[0].text)) throw new Error(res.content[0].text);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error('重试 ' + attempts + ' 次仍抢不到锁');
}

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-conc-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('两个进程同时写同一小节：16 条全部落盘，无残留锁/临时文件', async (t) => {
  const root = makeRoot(t);
  const ref = path.join(root, 'references');
  fs.writeFileSync(path.join(ref, 'core.md'), '# core — 并发测试（复核：2026-01-01）\n', 'utf8');

  const a = startServer({ MACHINE_ROOT: root });
  const b = startServer({ MACHINE_ROOT: root });
  t.after(() => Promise.all([a.close(), b.close()]));

  const jobs = [];
  for (const [tag, srv] of [['a', a], ['b', b]]) {
    for (let i = 0; i < 8; i += 1) {
      jobs.push(appendWithRetry(srv, { section: 'core', fact: '并发写入 ' + tag + i, source: 'test', kind: 'measured' }));
    }
  }
  const results = await Promise.all(jobs);
  assert.equal(results.length, 16);
  assert.ok(results.every((r) => r.appended === true || r.already_exists === true));

  const text = fs.readFileSync(path.join(ref, 'core.md'), 'utf8');
  const factLines = text.split(/\r?\n/).filter((line) => line.startsWith('- '));
  assert.equal(factLines.length, 16, '记录条数不对：\n' + text);

  for (const tag of ['a', 'b']) {
    for (let i = 0; i < 8; i += 1) {
      const count = factLines.filter((line) => line.includes('并发写入 ' + tag + i + '（来源：test）')).length;
      assert.equal(count, 1, tag + i + ' 应恰好出现一次，实际 ' + count);
    }
  }
  assert.deepEqual(fs.readdirSync(ref).filter((f) => f.endsWith('.lock') || f.endsWith('.tmp')), []);
  assert.ok(text.startsWith('# core — 并发测试（复核：2026-01-01）'), '首行不应被改写');
});

test('两个进程写不同小节：互不阻塞，各自完整', async (t) => {
  const root = makeRoot(t);
  const ref = path.join(root, 'references');
  fs.writeFileSync(path.join(ref, 'core.md'), '# core（复核：2026-01-01）\n', 'utf8');
  fs.writeFileSync(path.join(ref, 'tools.md'), '# tools（复核：2026-01-01）\n', 'utf8');

  const a = startServer({ MACHINE_ROOT: root });
  const b = startServer({ MACHINE_ROOT: root });
  t.after(() => Promise.all([a.close(), b.close()]));

  const started = Date.now();
  await Promise.all([
    ...Array.from({ length: 6 }, (_, i) => appendWithRetry(a, { section: 'core', fact: 'a' + i, source: 'test-a', kind: 'measured' })),
    ...Array.from({ length: 6 }, (_, i) => appendWithRetry(b, { section: 'tools', fact: 'b' + i, source: 'test-b', kind: 'measured' })),
  ]);
  const elapsed = Date.now() - started;

  const core = fs.readFileSync(path.join(ref, 'core.md'), 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- '));
  const tools = fs.readFileSync(path.join(ref, 'tools.md'), 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- '));
  assert.equal(core.length, 6);
  assert.equal(tools.length, 6);
  assert.ok(core.every((l) => l.includes('（来源：test-a）')));
  assert.ok(tools.every((l) => l.includes('（来源：test-b）')));
  // 不同小节不共享锁，12 次写入不应串成一条长队（阈值放宽，只防死锁）
  assert.ok(elapsed < 8000, '不同小节被互相阻塞了，耗时 ' + elapsed + 'ms');
});

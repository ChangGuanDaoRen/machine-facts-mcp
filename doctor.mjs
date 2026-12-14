#!/usr/bin/env node
// doctor —— 只读体检：不启动 MCP 服务、不修改任何数据、不删任何文件。
//
// 运行：node doctor.mjs      或      npm run doctor
// 退出码：0 = 正常，1 = 有 WARN（缺节/过期/未复核/重复/异常文件/残留锁），
//         2 = 有 ERROR（标题错、复核日期非法或在未来、符号链接越界、未知 kind、事实行格式异常、锁损坏），
//         3 = 配置错误（环境变量非法）
//
// 它是本机 CLI 诊断工具，所以会打印真实数据路径；MCP 工具返回则一律脱敏。

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveConfig, ConfigError, parseVerified, parseFactLine, looksLikeFactLine, firstLineTitle,
  daysBetween, today, readSectionText, inspectLock, MAX_SECTION_BYTES,
  MAX_REASONABLE_BYTES, ORPHAN_TMP_MS, KINDS,
} from './server.mjs';

const LEVELS = { ERROR: 0, WARN: 1, INFO: 2 };

/** 每条检查结果：{ level, code, section, message } */
function check(level, code, section, message) {
  return { level, code, section, message };
}

/** 目录是不是符号链接/junction（junction 在 lstat 里也报 isSymbolicLink）。 */
function isLinkLike(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function checkSection(config, section, now) {
  const out = [];
  const file = path.join(config.ref, section + '.md');
  let lstat;
  try {
    lstat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      out.push(check('WARN', 'missing', section, '文件不存在（可跑 machine_init 创建）'));
      return { out, exists: false };
    }
    out.push(check('ERROR', 'unreadable', section, '无法访问：' + error.code));
    return { out, exists: false };
  }

  if (lstat.isSymbolicLink()) {
    let real = null;
    try { real = fs.realpathSync.native(file); } catch { /* ignore */ }
    const realRef = (() => { try { return fs.realpathSync.native(config.ref); } catch { return null; } })();
    const inside = real && realRef && path.relative(realRef, real).split(path.sep)[0] !== '..';
    out.push(check('ERROR', 'symlink', section, '是符号链接或 junction' + (inside === false ? '，且指向数据目录之外' : '') + '；服务会拒绝读写，请换成普通文件'));
    return { out, exists: false };
  }
  if (!lstat.isFile()) {
    out.push(check('ERROR', 'not_a_file', section, '不是普通文件'));
    return { out, exists: false };
  }

  const size = lstat.size;
  if (size > MAX_REASONABLE_BYTES && size <= MAX_SECTION_BYTES) {
    out.push(check('WARN', 'huge', section, size + ' 字节，偏大（提醒阈值 ' + MAX_REASONABLE_BYTES + '），考虑拆分'));
  }

  // 与 MCP 工具走同一套有界读取：打开后就定大小，最多读 maxBytes + 1 字节，
  // 不会出现「stat 之后文件突然变大就无上限读进内存」
  let read;
  try {
    read = readSectionText(config.ref, section, { maxBytes: MAX_SECTION_BYTES });
  } catch (error) {
    const code = error.code === 'too_large' ? 'too_large' : (error.code || 'io_error');
    out.push(check('ERROR', code, section, error.message || '读取失败'));
    return { out, exists: true, size, skippedBody: true };
  }
  if (!read.exists) {
    out.push(check('WARN', 'missing', section, '文件在检查过程中消失（可跑 machine_init 创建）'));
    return { out, exists: false };
  }
  const text = read.text;

  const first = (text.split(/\r?\n/, 1)[0] ?? '').replace(/^\uFEFF/, '');
  const isEmpty = text.trim() === '';
  if (isEmpty) {
    out.push(check('WARN', 'empty', section, '空文件'));
  } else if (!/^#\s+\S/.test(first)) {
    out.push(check('ERROR', 'bad_title', section, '首行不是「# 标题」'));
  } else {
    const title = firstLineTitle(text);
    const head = title.split(/[—–\-－:：]/)[0].trim().toLowerCase();
    if (head && head !== section.toLowerCase() && !head.startsWith(section.toLowerCase())) {
      out.push(check('WARN', 'title_mismatch', section, '标题是「' + title + '」，与文件名不一致（不算错，但搜的人容易找不到）'));
    }
  }

  const verified = parseVerified(text);
  if (verified.status === 'invalid') {
    out.push(check('ERROR', 'invalid_date', section, '首行复核日期不是合法的 YYYY-MM-DD'));
  } else if (verified.status === 'missing') {
    out.push(check('WARN', 'unverified', section, '没有复核日期，整节未复核'));
  } else {
    const age = daysBetween(verified.value, now);
    if (age !== null && age < 0) {
      out.push(check('ERROR', 'future_date', section, '复核日期 ' + verified.value + ' 在未来（' + (-age) + ' 天后）'));
    } else if (age !== null && age > config.staleDays) {
      out.push(check('WARN', 'stale', section, '复核日期 ' + verified.value + '，已 ' + age + ' 天，超过 ' + config.staleDays + ' 天'));
    }
  }

  // 事实行：格式、类别、重复
  const seen = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const parsed = parseFactLine(raw);
    if (!parsed) {
      if (looksLikeFactLine(raw)) {
        out.push(check('ERROR', 'bad_fact_line', section, '第 ' + (i + 1) + ' 行像事实行但格式不对：' + raw.trim().slice(0, 60)));
      }
      continue;
    }
    if (parsed.kind !== null && !KINDS.includes(parsed.kind)) {
      out.push(check('ERROR', 'unknown_kind', section, '第 ' + (i + 1) + ' 行类别「' + parsed.kind + '」不在 ' + KINDS.join('/') + ' 里'));
    }
    if (!parsed.hasSource) {
      out.push(check('WARN', 'fact_without_source', section, '第 ' + (i + 1) + ' 行事实没有来源'));
    }
    const key = parsed.date + '\u0000' + parsed.fact + '\u0000' + parsed.source;
    if (seen.has(key)) {
      out.push(check('WARN', 'duplicate', section, '第 ' + (i + 1) + ' 行与第 ' + seen.get(key) + ' 行重复：' + parsed.fact.slice(0, 40)));
    } else {
      seen.set(key, i + 1);
    }
  }
  return { out, exists: true, size };
}

/** 锁与残留临时文件：只报告，绝不删除或移动。 */
function checkLeftovers(config) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(config.ref);
  } catch {
    return out;
  }
  const now = Date.now();
  for (const name of entries) {
    const full = path.join(config.ref, name);
    if (name.startsWith('.') && name.endsWith('.lock')) {
      const section = name.slice(1, -'.lock'.length);
      const info = inspectLock(full);
      if (info.state === 'absent') continue;
      if (info.state === 'broken') {
        out.push(check('ERROR', 'broken_lock', section, '锁「' + name + '」不是目录（' + info.reason + '），服务会一直等到超时；确认没有进程在写该小节后手工删除'));
        continue;
      }
      if (info.state === 'active') {
        out.push(check('INFO', 'active_lock', section, '正在被 pid ' + info.owner.pid + ' 持有（' + info.ageSeconds + ' 秒前活动）'));
      } else if (info.state === 'stale') {
        out.push(check('WARN', 'stale_lock', section, '持有者 pid ' + info.owner.pid + ' 已不存在，残留锁不会自动回收：确认没有进程在写该小节后，手工删除 ' + name));
      } else {
        out.push(check('WARN', 'orphan_lock', section, '锁目录里没有可用的 owner.json（' + info.reason + '，' + info.ageSeconds + ' 秒前活动）：确认没有进程在写该小节后，手工删除 ' + name));
      }
      for (const inner of safeReaddir(full)) {
        if (inner === 'payload.tmp') out.push(check('INFO', 'tmp_in_lock', section, '锁目录里有未完成的临时文件（写入中途被杀，随锁一起留给人工确认）'));
      }
      continue;
    }
    if (name.startsWith('.mf-tmp-')) {
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      const age = now - st.mtimeMs;
      const level = age > ORPHAN_TMP_MS ? 'WARN' : 'INFO';
      out.push(check(level, 'tmp_file', null, '残留临时文件 ' + name + '（' + Math.round(age / 1000) + ' 秒未动）'));
      continue;
    }
    if (name.startsWith('.') && name.includes('.claim-')) {
      // v1.2 及更早版本的锁隔离目录名；现在不再产生，历史残留只提示
      out.push(check('INFO', 'legacy_claim', null, '旧版锁隔离目录 ' + name + '（现在的版本不再产生），确认无进程在写后可手工删除'));
      continue;
    }
    if (name.startsWith('.') && !name.endsWith('.md')) {
      out.push(check('INFO', 'unknown_dotfile', null, '数据目录里的未知隐藏文件 ' + name + '，服务不会读写它'));
      continue;
    }
  }
  return out;
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

export function runDoctor(env = process.env, nowDate = new Date()) {
  const config = resolveConfig(env);
  const now = today(nowDate);
  const results = [];

  // 根目录与 references
  if (!fs.existsSync(config.ref)) {
    results.push(check('WARN', 'no_data_dir', null, '数据目录不存在，尚未初始化（跑 machine_init）'));
  } else if (isLinkLike(config.ref)) {
    results.push(check('INFO', 'ref_symlink', null, '数据目录本身是符号链接/junction，服务会按真实路径做边界判断'));
  } else if (!fs.statSync(config.ref).isDirectory()) {
    results.push(check('ERROR', 'ref_not_dir', null, '数据目录不是目录'));
  }

  const sections = [];
  for (const section of config.sections) {
    const { out, exists, size } = checkSection(config, section, now);
    results.push(...out);
    sections.push({ section, exists, size });
  }
  results.push(...checkLeftovers(config));

  // 未纳入 MACHINE_SECTIONS 的多余 md 文件：不算错，提醒一下
  for (const name of safeReaddir(config.ref)) {
    if (!name.endsWith('.md')) continue;
    const base = name.slice(0, -3);
    if (config.sections.includes(base) || base === 'README') continue;
    results.push(check('INFO', 'extra_file', null, name + ' 不在 MACHINE_SECTIONS 里，服务不会读它'));
  }

  const counts = { ERROR: 0, WARN: 0, INFO: 0 };
  for (const r of results) counts[r.level] += 1;
  const status = counts.ERROR > 0 ? 'ERROR' : counts.WARN > 0 ? 'WARN' : 'OK';
  return { config, now, sections, results, counts, status };
}

function main() {
  let report;
  try {
    report = runDoctor(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error('配置错误：' + error.message);
      process.exit(3);
    }
    throw error;
  }
  const { config, now, sections, results, counts, status } = report;
  const line = (label, list) => {
    console.log(label.padEnd(16) + list.length + (list.length ? '  (' + list.join(', ') + ')' : ''));
  };
  const byCode = (code) => results.filter((r) => r.code === code).map((r) => r.section ?? '-');

  console.log('Machine Facts Doctor');
  console.log('');
  console.log('数据目录：' + config.ref);
  console.log('复核阈值：' + config.staleDays + ' 天');
  console.log('今天：    ' + now);
  console.log('');
  console.log('Sections:       ' + sections.length);
  console.log('Available:      ' + sections.filter((s) => s.exists).length);
  line('Missing:', byCode('missing'));
  line('Empty:', byCode('empty'));
  line('Bad title:', byCode('bad_title'));
  line('Title mismatch:', byCode('title_mismatch'));
  line('Invalid date:', byCode('invalid_date'));
  line('Future date:', byCode('future_date'));
  line('Unverified:', byCode('unverified'));
  line('Stale:', byCode('stale'));
  line('Too large:', [...byCode('huge'), ...byCode('too_large')]);
  line('Duplicates:', byCode('duplicate'));
  line('Unknown kind:', byCode('unknown_kind'));
  line('Bad fact line:', byCode('bad_fact_line'));
  line('Symlinks:', byCode('symlink'));
  line('Stale/orphan locks:', [...byCode('stale_lock'), ...byCode('orphan_lock')]);
  line('Broken locks:', byCode('broken_lock'));
  line('Leftover tmp:', byCode('tmp_file'));
  console.log('');

  const ordered = [...results].sort((a, b) => LEVELS[a.level] - LEVELS[b.level]);
  for (const r of ordered) {
    const where = r.section ? r.section + '：' : '';
    console.log('[' + r.level + '] ' + where + r.message);
  }
  if (ordered.length === 0) console.log('（没有发现问题）');
  console.log('');
  console.log('Status: ' + status + '  (ERROR ' + counts.ERROR + ' / WARN ' + counts.WARN + ' / INFO ' + counts.INFO + ')');
  console.log('');
  console.log('提示：缺节可以补跑 machine_init；过期/未复核的节要人工复核后改首行日期；');
  console.log('      重复记录请人工确认后删掉多余的那行（工具只追加，不会替你删）；');
  console.log('      残留锁不会自动回收：确认没有进程在写该小节后，手工删掉 references/.<小节>.lock 目录。');

  process.exit(status === 'OK' ? 0 : status === 'WARN' ? 1 : 2);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).toLowerCase();
if (invokedDirectly) main();

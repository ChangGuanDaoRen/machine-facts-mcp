#!/usr/bin/env node
// doctor —— 只读体检：不启动 MCP 服务、不修改任何数据。
//
// 运行：node doctor.mjs      或      npm run doctor
// 退出码：0 = 正常，1 = 有警告（缺节/过期/无效日期/重复/异常文件），2 = 配置错误

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveConfig, ConfigError, parseVerified, parseFactLine, firstLineTitle, daysBetween, today,
} from './server.mjs';

const MAX_REASONABLE_BYTES = 1024 * 1024;

function main() {
  let config;
  try {
    config = resolveConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error('配置错误：' + error.message);
      process.exit(2);
    }
    throw error;
  }

  const now = today();
  const report = { sections: config.sections.length, available: 0, missing: [], stale: [], unverified: [], invalid: [], empty: [], huge: [], badTitle: [], duplicates: [] };

  for (const section of config.sections) {
    const file = path.join(config.ref, section + '.md');
    if (!fs.existsSync(file)) { report.missing.push(section); continue; }
    report.available += 1;
    const stat = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8');
    const first = text.split(/\r?\n/, 1)[0] ?? '';
    if (!/^#\s+\S/.test(first)) report.badTitle.push(section);
    if (text.trim() === '') report.empty.push(section);
    if (stat.size > MAX_REASONABLE_BYTES) report.huge.push({ section, bytes: stat.size });

    const verified = parseVerified(text);
    if (verified.status === 'invalid') report.invalid.push(section);
    if (verified.status === 'missing') report.unverified.push(section);
    if (verified.value) {
      const age = daysBetween(verified.value, now);
      if (age !== null && age > config.staleDays) report.stale.push({ section, verified: verified.value, ageDays: age });
    }

    // 重复记录：同一天、同事实、同来源（类别不同也算重复，交给人工判断）
    const seen = new Map();
    for (const line of text.split(/\r?\n/)) {
      const fact = parseFactLine(line);
      if (!fact) continue;
      const key = fact.date + '\u0000' + fact.fact + '\u0000' + fact.source;
      if (seen.has(key)) report.duplicates.push({ section, date: fact.date, fact: fact.fact });
      else seen.set(key, true);
    }
  }

  const warnings = report.missing.length + report.stale.length + report.unverified.length
    + report.invalid.length + report.empty.length + report.huge.length + report.badTitle.length + report.duplicates.length;

  console.log('Machine Facts Doctor');
  console.log('');
  console.log('数据目录：' + config.ref);
  console.log('复核阈值：' + config.staleDays + ' 天');
  console.log('');
  console.log('Sections:       ' + report.sections);
  console.log('Available:      ' + report.available);
  console.log('Missing:        ' + report.missing.length + (report.missing.length ? '  (' + report.missing.join(', ') + ')' : ''));
  console.log('Stale:          ' + report.stale.length + (report.stale.length ? '  (' + report.stale.map((s) => s.section + ' ' + s.ageDays + '天').join(', ') + ')' : ''));
  console.log('Unverified:     ' + report.unverified.length + (report.unverified.length ? '  (' + report.unverified.join(', ') + ')' : ''));
  console.log('Invalid date:   ' + report.invalid.length + (report.invalid.length ? '  (' + report.invalid.join(', ') + ')' : ''));
  console.log('Bad title:      ' + report.badTitle.length + (report.badTitle.length ? '  (' + report.badTitle.join(', ') + ')' : ''));
  console.log('Empty:          ' + report.empty.length + (report.empty.length ? '  (' + report.empty.join(', ') + ')' : ''));
  console.log('Too large:      ' + report.huge.length + (report.huge.length ? '  (' + report.huge.map((h) => h.section + ' ' + h.bytes + 'B').join(', ') + ')' : ''));
  console.log('Duplicates:     ' + report.duplicates.length);
  for (const dup of report.duplicates.slice(0, 10)) {
    console.log('  - ' + dup.section + ' ' + dup.date + '：' + dup.fact.slice(0, 60));
  }
  console.log('');
  console.log('Status: ' + (warnings === 0 ? 'OK' : 'WARNING'));
  console.log('');
  console.log('提示：缺节可以补跑 machine_init；过期/未复核的节要人工复核后改首行日期；');
  console.log('      重复记录请人工确认后删掉多余的那行（工具只追加，不会替你删）。');

  process.exit(warnings === 0 ? 0 : 1);
}

main();

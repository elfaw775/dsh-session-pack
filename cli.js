#!/usr/bin/env node
/**
 * dsh-session-pack CLI —— 不依赖 DSH Host 也能打包/还原会话。
 *
 *   dsh-session-pack pack [--all] [--workspace <slug子串>] [<会话id...>]
 *                         [--out <目录>] [--raw] [--no-media]
 *   dsh-session-pack restore <zip> [--dsh-home <目录>] [--overwrite] [--dry-run]
 *   dsh-session-pack peek <zip>
 *   dsh-session-pack list [--out <目录>]
  dsh-session-pack repair [--dsh-home <DSH目录>] [--dry-run]   # 修复历史版本写坏的日志
 */
import os from 'node:os';
import path from 'node:path';
import { pack, restore, listZips, listRestorable, fmtBytes, resolveDshHome, repairSessionLogs } from './engine.js';

function parse(argv) {
  const valueFlags = new Set(['--out', '--dsh-home', '--workspace', '--target-cwd']);
  const flags = new Set();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valueFlags.has(a)) flags.add(`${a}=${argv[++i]}`);
    else if (a.startsWith('--')) flags.add(a);
    else positional.push(a);
  }
  const get = (name) => {
    const hit = [...flags].find((f) => f.startsWith(`${name}=`));
    return hit ? hit.slice(name.length + 1) : undefined;
  };
  return { flags, positional, get };
}

const USAGE = `dsh-session-pack —— 把 DSH 会话打包成 ZIP，或从 ZIP 还原

  dsh-session-pack pack [--all] [--workspace <工作区slug子串>] [<会话id或前缀...>]
                        [--out <输出目录>] [--raw] [--no-media]
  dsh-session-pack restore <zip|目录> [--dsh-home <DSH目录>] [--target-cwd <工作区>]
                            [--overwrite] [--dry-run]
  dsh-session-pack peek <zip>
  dsh-session-pack list [--out <目录>]
  dsh-session-pack repair [--dsh-home <DSH目录>] [--dry-run]   # 修复历史版本写坏的日志

默认 DSH 目录：$DSH_HOME，未设置则 ~/.dsh
默认输出目录：~/Downloads/dsh-session-pack
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const cli = parse(rest);
  const outDir = cli.get('--out') ?? path.join(os.homedir(), 'Downloads', 'dsh-session-pack');
  const dshHome = cli.get('--dsh-home');

  if (cmd === 'pack') {
    if (!cli.flags.has('--all') && !cli.positional.length && !cli.get('--workspace')) {
      process.stderr.write('提示：未指定范围，默认打包全部会话（等同 --all）\n');
    }
    const result = pack({
      dshHome,
      sessionIds: cli.positional.length ? cli.positional : undefined,
      workspace: cli.get('--workspace'),
      outDir,
      includeJsonl: cli.flags.has('--raw'),
      includeMedia: !cli.flags.has('--no-media'),
    });
    process.stdout.write(`${result.sessions} 个会话、${result.records} 条记录 → ${result.zipPath}（${fmtBytes(result.bytes)}）\n`);
    if (result.mediaCopied) process.stdout.write(`附件 ${result.mediaCopied} 个\n`);
    return 0;
  }

  if (cmd === 'restore') {
    const zipPath = cli.positional[0];
    if (!zipPath) {
      process.stderr.write('用法：dsh-session-pack restore <zip> [--overwrite] [--dry-run]\n');
      return 2;
    }
    const r = await restore({
      zipPath,
      dshHome,
      overwrite: cli.flags.has('--overwrite'),
      dryRun: cli.flags.has('--dry-run'),
      targetCwd: cli.get('--target-cwd'),
    });
    process.stdout.write(`${r.dryRun ? '演练' : '还原'}完成：${r.restored.length} 个会话，跳过 ${r.skipped.length}，失败 ${r.failed.length}\n`);
    for (const s of r.restored.slice(0, 10)) process.stdout.write(`  • ${s.id}${s.cwd ? ` → ${s.cwd}` : ''}${s.replaced ? '（覆盖）' : ''}\n`);
    if (r.restored.length > 10) process.stdout.write(`  … 另外 ${r.restored.length - 10} 个\n`);
    if (r.attachments.copied) process.stdout.write(`附件写入 ${r.attachments.copied} 个\n`);
    for (const w of r.warnings.slice(0, 5)) process.stdout.write(`⚠️  ${w}\n`);
    if (r.note) process.stdout.write(`${r.note}\n`);
    return r.failed.length && !r.restored.length ? 1 : 0;
  }

  if (cmd === 'peek') {
    const zipPath = cli.positional[0];
    if (!zipPath) {
      process.stderr.write('用法：dsh-session-pack peek <zip>\n');
      return 2;
    }
    const info = await listRestorable(zipPath);
    if (info.source === 'index.json') {
      process.stdout.write(`会话 ${info.sessions.length} 个，生成于 ${info.generatedAt ?? '-'}\n`);
      for (const s of info.sessions.slice(0, 20)) process.stdout.write(`  • ${(s.title ?? '(无标题)').slice(0, 50)}  ${s.records ?? '?'} 条  ${s.cwd ?? ''}\n`);
      if (info.sessions.length > 20) process.stdout.write(`  … 另外 ${info.sessions.length - 20} 个\n`);
    } else {
      process.stdout.write(`扫描到 ${info.sessions.length} 个会话日志\n`);
      for (const s of info.sessions.slice(0, 20)) process.stdout.write(`  • ${s.file} → ${s.id ?? '?'}\n`);
    }
    return 0;
  }

  if (cmd === 'repair') {
    const report = repairSessionLogs({ dshHome, dryRun: cli.flags.has('--dry-run') });
    process.stdout.write(
      `${report.dryRun ? '（演练）' : ''}扫描 ${report.scanned} 个会话：损坏 ${report.broken.length}，修复 ${report.repaired.length}，失败 ${report.failed.length}\n`,
    );
    for (const b of report.broken.slice(0, 10)) process.stdout.write(`  · ${b.id} — ${b.reason}\n`);
    for (const f of report.failed.slice(0, 10)) process.stdout.write(`  · 失败 ${f.id} — ${f.reason}\n`);
    return 0;
  }

  if (cmd === 'list') {
    const zips = listZips(outDir);
    process.stdout.write(`DSH 目录：${resolveDshHome(dshHome)}\n`);
    if (!zips.length) {
      process.stdout.write(`${outDir} 下还没有压缩包\n`);
      return 0;
    }
    for (const z of zips) process.stdout.write(`  ${z.name}  ${fmtBytes(z.bytes)}\n`);
    return 0;
  }

  process.stderr.write(`未知命令：${cmd}\n\n${USAGE}`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`错误：${error?.message ?? error}\n`);
    process.exit(1);
  },
);

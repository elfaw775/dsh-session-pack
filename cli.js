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
  dsh-session-pack import --source openclaw|pi|claude-code|codex|chatgpt [--list] [--session <id前缀>]
                          [--db <sqlite文件>] [--root <目录>] [--file <chatgpt-raw.json>] [--dsh-home <DSH目录>]
                          [--cwd <工作区>] [--overwrite] [--dry-run] [--limit N]   # 把别家的会话转成 DSH 会话
  dsh-session-pack export --to codex [--session <id前缀>] [--all] [--codex-home <目录>] [--dry-run]  # DSH 会话写成 Codex rollout
 */
import os from 'node:os';
import path from 'node:path';
import { pack, restore, listZips, listRestorable, fmtBytes, resolveDshHome, repairSessionLogs, defaultWorkspacePath, discoverSessions } from './engine.js';
import { readSessions } from './sources/index.js';
import { writeDshSession, toDshRecords } from './sources/to-dsh.js';
import { writeCodexSession } from './sources/to-codex.js';
import { enqueueSessionRefresh } from './session-notify.js';

function parse(argv) {
  const valueFlags = new Set(['--out', '--dsh-home', '--workspace', '--target-cwd', '--target-root', '--fallback-cwd', '--source', '--db', '--root', '--file', '--session', '--limit', '--cwd', '--to', '--codex-home']);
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
                            [--target-root <目标根目录>] [--overwrite] [--dry-run]
  dsh-session-pack peek <zip>
  dsh-session-pack list [--out <目录>]
  dsh-session-pack repair [--dsh-home <DSH目录>] [--dry-run]   # 修复历史版本写坏的日志
  dsh-session-pack import --source openclaw|pi|claude-code|codex|chatgpt [--list] [--session <id前缀>]
                          [--db <sqlite文件>] [--root <目录>] [--file <chatgpt-raw.json>] [--dsh-home <DSH目录>]
                          [--cwd <工作区>] [--overwrite] [--dry-run] [--limit N]   # 把别家的会话转成 DSH 会话
  dsh-session-pack export --to codex [--session <id前缀>] [--all] [--codex-home <目录>] [--dry-run]  # DSH 会话写成 Codex rollout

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
    if (result.workspaceSnapshot) process.stdout.write(`workspace.json 快照：${result.workspaceCount} 个 workspace\n`);
    if (result.mediaCopied) process.stdout.write(`附件 ${result.mediaCopied} 个\n`);
    for (const w of result.warnings ?? []) process.stdout.write(`⚠️  ${w}\n`);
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
      targetRoot: cli.get('--target-root'),
      fallbackCwd: cli.get('--fallback-cwd') ?? defaultWorkspacePath(dshHome),
    });
    process.stdout.write(`${r.dryRun ? '演练' : '还原'}完成：${r.restored.length} 个会话，跳过 ${r.skipped.length}，失败 ${r.failed.length}\n`);
    for (const s of r.restored.slice(0, 10)) process.stdout.write(`  • ${s.id}${s.cwd ? ` → ${s.cwd}` : ''}${s.replaced ? '（覆盖）' : ''}\n`);
    if (r.restored.length > 10) process.stdout.write(`  … 另外 ${r.restored.length - 10} 个\n`);
    if (r.attachments.copied) process.stdout.write(`附件写入 ${r.attachments.copied} 个\n`);
    if (r.workspaceState) {
      process.stdout.write('提示：CLI 只还原会话日志；workspace.json 合并和模型路由适配需在 DSH 中通过插件/工具执行（本机不会直接改写 workspace.json 或模型选择）。\n');
    }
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

  if (cmd === 'import') {
    const source = cli.get('--source');
    if (!source) {
      process.stderr.write('用法：dsh-session-pack import --source openclaw|pi|claude-code|codex|chatgpt [--list] [--session <id前缀>]\n');
      return 2;
    }
    const limit = cli.get('--limit') ? Number(cli.get('--limit')) : Infinity;
    let sessions;
    try {
      if (source === 'chatgpt' && !cli.get('--file') && !cli.get('--root')) {
        throw new Error('chatgpt 来源需要 --file <JSON 文件> 或 --root <JSON 文件/目录>');
      }
      sessions = readSessions(source, { db: cli.get('--db'), root: cli.get('--root'), file: cli.get('--file') });
    } catch (error) {
      process.stderr.write(`读取失败：${error?.message ?? error}\n`);
      return 1;
    }
    process.stdout.write(`来源 ${source}：发现 ${sessions.length} 个有消息的会话\n`);

    if (cli.flags.has('--list')) {
      for (const ir of sessions.slice(0, limit)) {
        const where = ir.cwd ?? ir.dbPath ?? ir.file ?? '';
        process.stdout.write(`  ${ir.id}  ${String(ir.messages.length).padStart(4)} 条消息  ${ir.title.slice(0, 30)}\n    ${where}\n`);
      }
      return 0;
    }

    const wanted = cli.get('--session') ?? cli.positional[0];
    let chosen = sessions;
    if (wanted) {
      chosen = sessions.filter((ir) => ir.id === wanted || ir.id.startsWith(wanted));
      if (!chosen.length) {
        process.stderr.write(`没有匹配的会话：${wanted}\n`);
        return 1;
      }
    }
    chosen = chosen.slice(0, limit);

    let ok = 0;
    let skipped = 0;
    const failures = [];
    const writtenIds = [];
    for (const ir of chosen) {
      const cwdOverride = cli.get('--cwd');
      try {
        const target = cwdOverride ? { ...ir, cwd: cwdOverride } : ir;
        const result = writeDshSession(target, { dshHome, overwrite: cli.flags.has('--overwrite'), dryRun: cli.flags.has('--dry-run') });
        if (result.skipped) {
          skipped++;
          process.stdout.write(`  跳过 ${result.id}：${result.skipped}\n`);
          continue;
        }
        ok++;
        writtenIds.push(result.id);
        if (ok <= 10) process.stdout.write(`  ${cli.flags.has('--dry-run') ? '可转换' : '已写入'} ${result.id}  ${result.records} 条记录  → ${result.path}\n`);
      } catch (error) {
        failures.push({ id: ir.id, reason: error?.message ?? String(error) });
      }
    }
    process.stdout.write(`\n合计：${cli.flags.has('--dry-run') ? '可转换' : '已写入'} ${ok} 个，跳过 ${skipped} 个，失败 ${failures.length} 个\n`);
    for (const f of failures.slice(0, 10)) process.stdout.write(`  ✗ ${f.id} — ${f.reason}\n`);
    if (!cli.flags.has('--dry-run') && writtenIds.length) {
      try {
        const queued = enqueueSessionRefresh(resolveDshHome(dshHome), writtenIds, { kind: 'import' });
        if (queued) process.stdout.write('已排队 DSH 会话列表刷新：运行中的 DSH Host 会自动挂载到 cwd 工作区并通知侧栏。\n');
      } catch (error) {
        process.stdout.write(`⚠️  写入 DSH 会话列表刷新请求失败：${error?.message ?? error}\n`);
      }
    }
    return failures.length && !ok ? 1 : 0;
  }

  if (cmd === 'export') {
    const to = cli.get('--to');
    if (to !== 'codex') {
      process.stderr.write('目前只支持：export --to codex\n');
      return 2;
    }
    if (!cli.flags.has('--all') && !cli.get('--session')) {
      process.stderr.write('需要 --session <id前缀> 或 --all\n');
      return 2;
    }
    const all = discoverSessions(dshHome);
    const wanted = cli.get('--session');
    const targets = wanted ? all.filter((s) => s.id === wanted || s.id.startsWith(wanted)) : all;
    if (!targets.length) {
      process.stderr.write(`没有匹配的 DSH 会话：${wanted ?? ''}\n`);
      return 1;
    }
    let ok = 0;
    const failed = [];
    for (const s of targets) {
      try {
        const r = writeCodexSession(s.file, { codexHome: cli.get('--codex-home'), dryRun: cli.flags.has('--dry-run') });
        ok++;
        if (ok <= 8) process.stdout.write(`  ${cli.flags.has('--dry-run') ? '可写入' : '已写入'} ${s.id} → ${r.path}（${r.lines} 行）\n`);
      } catch (error) {
        failed.push({ id: s.id, reason: error?.message ?? String(error) });
      }
    }
    process.stdout.write(`\n合计：${cli.flags.has('--dry-run') ? '可写入' : '已写入'} ${ok} 个，失败 ${failed.length} 个\n`);
    for (const f of failed.slice(0, 5)) process.stdout.write(`  ✗ ${f.id} — ${f.reason}\n`);
    process.stdout.write('写入后运行 codex migrate-rollouts --apply 让 Codex 收录（新版 Codex 用 SQLite 线程历史）。\n');
    return failed.length && !ok ? 1 : 0;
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

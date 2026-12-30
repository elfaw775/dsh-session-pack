/**
 * dsh-session-pack —— DSH 会话打包 / 还原插件（Host 半边）
 *
 * /pack               打包当前会话
 * /pack all           打包全部会话
 * /pack workspace     打包当前工作区的会话
 * /pack <id前缀>      打包指定会话
 * /pack list          列出已生成的压缩包
 * /pack peek <zip>    查看压缩包内容（不写入）
 * /pack restore <zip> 从压缩包还原会话（可选 --overwrite / --dry-run）
 *
 * 同时注册模型工具 pack_sessions / restore_sessions，与斜杠命令共用同一套实现。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { pack, restore, listZips, listRestorable, discoverSessions, readLog, projectKey, fmtBytes, repairSessionLogs, defaultWorkspacePath } from './engine.js';
import { samePath, ensureWorkspaceAtPath, mergeRestoredWorkspaceState } from './workspace-merge.js';
import { adaptSessionModels } from './model-adaptation.js';
import { announceSessionList, processSessionRefreshInbox, sessionRefreshInboxDir } from './session-notify.js';

/**
 * DSH Host packages are not always resolvable from an npm-linked plugin file
 * (DSH 0.3 loads the profile package through a real path outside the app's
 * node_modules). Resolve from the regular module resolver first, then from the
 * Host installation advertised by DSH_INSTALL_DIR.
 */
function findDshHostPackage(specifier) {
  const candidates = [];
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.dirname(process.env.DSH_INSTALL_DIR));
  for (const arg of process.argv.slice(1)) {
    if (typeof arg !== 'string' || !/app\.asar|dsh/i.test(arg)) continue;
    let dir = path.resolve(arg.replace(/^--[^=]+=/, ''));
    try {
      if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
    } catch {
      dir = path.dirname(dir);
    }
    candidates.push(dir);
  }
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh'));
  for (let dir of candidates) {
    for (let depth = 0; depth < 12; depth += 1) {
      const candidate = path.join(dir, 'node_modules', ...specifier.split('/'));
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

async function importDshHostPackage(specifier, entry) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  const packageDir = findDshHostPackage(specifier);
  if (!packageDir) throw new Error(`无法解析 DSH Host 依赖 ${specifier}`);
  return import(pathToFileURL(path.join(packageDir, ...entry.split('/'))).href);
}

const z = (await importDshHostPackage('@deepseek-ai/schemastery', 'lib/index.mjs')).default;
const { defineTool } = await importDshHostPackage('@deepseek-ai/dsh-tools', 'lib/index.js');

/** Cordis 插件名。 */
export const name = 'session-pack';

/** 需要的能力。 */
export const inject = ['commands', 'tools'];

const DEFAULT_OUT = path.join(os.homedir(), 'Downloads', 'dsh-session-pack');

/** 浏览器下载用的 Host 路由；客户端用文档相对路径 `api/session.pack` 访问。 */
export const PACK_ROUTE = '/api/session.pack';

/** 导入（还原）用的 Host 路由；客户端设置页调用。 */
export const UNPACK_ROUTE = '/api/session.unpack';

/** 全量打包路由（结果写盘，不经浏览器传输）。 */
export const PACK_ALL_ROUTE = '/api/session.pack-all';

/** 自检路由：让界面能直接显示 Host 侧版本与路由状态。 */
export const INFO_ROUTE = '/api/session.pack-info';

/** 修复历史版本写坏的会话日志（第一帧不合规）。 */
export const REPAIR_ROUTE = '/api/session.repair';

/** 插件版本：直接读 manifest，避免自检里的版本号与 package.json 不同步。 */
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

/** 可调参数（在 cordis.patch.yml 的 config 里覆盖）。 */
export const Config = z.object({
  outDir: z.string().default(DEFAULT_OUT),
  includeMarkdown: z.boolean().default(true),
  includeLog: z.boolean().default(true),
  includeJsonl: z.boolean().default(false),
  includeMedia: z.boolean().default(true),
  revealInFinder: z.boolean().default(true),
  createWorkspaceDirs: z.boolean().default(true),
  /** 跨机器导入时，原工作区不存在则自动挂到这个工作区（空 = 自动取 DSH 默认工作区）。 */
  defaultWorkspace: z.string().default(''),
  compressionLevel: z.number().default(6),
});

/** 取当前会话标识；不同版本字段位置不同，逐个探测。 */
function liveSessionId(agent) {
  const candidates = [agent?.session?.id, agent?.sessionId, agent?.session?.sessionId];
  for (const c of candidates) if (typeof c === 'string' && c.length) return c;
  return null;
}

/** 最近活动的会话（无参 /pack 的兜底）。 */
function latestSession(dshHome) {
  const all = discoverSessions(dshHome);
  return all.length ? all[all.length - 1] : null;
}

function sessionCwd(dshHome, id) {
  const file = discoverSessions(dshHome).find((s) => s.id === id)?.file;
  if (!file) return null;
  try {
    const head = readLog(file).records[0];
    return head?.cwd ?? null;
  } catch {
    return null;
  }
}

function reveal(zipPath) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const args = process.platform === 'darwin' ? ['-R', zipPath] : process.platform === 'win32' ? ['/select,', zipPath] : [path.dirname(zipPath)];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* 打不开就算了，路径已经回给用户 */
  }
}

const ok = (text) => ({ kind: 'success', text });
const fail = (text) => ({ kind: 'error', text });

function summarizePack(r) {
  return [
    `已打包 ${r.sessions} 个会话（${r.records.toLocaleString()} 条记录，原始日志 ${fmtBytes(r.sourceBytes)}）`,
    `压缩包：${r.zipPath}（${fmtBytes(r.bytes)}）`,
    r.mediaCopied ? `附件：${r.mediaCopied} 个` : null,
    r.truncated?.length ? `注意：${r.truncated.length} 个会话的对话稿被截断（保留了最新的部分，原始日志完整）` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function summarizeRestore(r) {
  const lines = [];
  lines.push(r.dryRun ? `（演练，未写入）可还原 ${r.restored.length} 个会话` : `已还原 ${r.restored.length} 个会话`);
  for (const s of r.restored.slice(0, 8)) lines.push(`  • ${s.id}${s.cwd ? `  →  ${s.cwd}` : ''}${s.replaced ? '（覆盖）' : ''}`);
  if (r.restored.length > 8) lines.push(`  … 另外 ${r.restored.length - 8} 个`);
  if (r.skipped.length) lines.push(`跳过 ${r.skipped.length} 个（目标已存在，加 --overwrite 覆盖）`);
  if (r.failed.length) lines.push(`失败 ${r.failed.length} 个：${r.failed.map((f) => `${f.id}: ${f.reason}`).join('; ')}`);
  if (r.attachments.copied || r.attachments.mismatched) {
    lines.push(`附件：写入 ${r.attachments.copied} 个，已存在 ${r.attachments.skipped} 个${r.attachments.mismatched ? `，校验失败 ${r.attachments.mismatched} 个` : ''}`);
  }
  if (r.workspaces.length) lines.push(`工作区：${r.workspaces.join(', ')}`);
  if (r.workspaceMerge) {
    lines.push(
      `工作区合并：${r.workspaceMerge.mode}，新增成员 ${r.workspaceMerge.attachedSessions}，恢复归档 ${r.workspaceMerge.archivedSessions}，恢复置顶 ${r.workspaceMerge.pinnedSessions}`,
    );
  }
  if (r.modelAdaptation) {
    const fallback = r.modelAdaptation.environment?.defaultSelection;
    lines.push(
      `模型适配：${r.modelAdaptation.adapted} 个会话自动切换`
      + `${r.modelAdaptation.unchanged ? `，${r.modelAdaptation.unchanged} 个保持原路由` : ''}`
      + `${r.modelAdaptation.failed ? `，${r.modelAdaptation.failed} 个失败` : ''}`
      + `${r.modelAdaptation.unresolved ? `，${r.modelAdaptation.unresolved} 个无可用目标模型` : ''}`
      + `${fallback ? `（目标默认 ${fallback.provider}/${fallback.model}）` : ''}`,
    );
  }
  if (r.listRefresh?.announced) lines.push(`会话列表已通知刷新：${r.listRefresh.announced} 个会话`);
  for (const w of r.warnings.slice(0, 4)) lines.push(`⚠️ ${w}`);
  if (r.note) lines.push(r.note);
  return lines.join('\n');
}

/**
 * 取得工作区注册表服务（DSH 的 `ctx.workspaceRegistry`）。
 * @param ctx - Host 插件上下文
 * @returns 注册表服务或 null
 */
function resolveWorkspaceRegistry(ctx) {
  for (const attempt of [() => (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null), () => Reflect.get(ctx, 'workspaceRegistry')]) {
    try {
      const candidate = attempt();
      if (candidate && typeof candidate.list === 'function') return candidate;
    } catch {
      /* 该部署没有工作区功能 */
    }
  }
  return null;
}

/**
 * 把会话挂进它 cwd 对应的已注册工作区（走 DSH 官方 API，顺带用 DSH 的读取器校验会话头）。
 * @param ctx - Host 上下文
 * @param sessionId - 会话 id
 * @returns 结果描述
 */
async function attachSessionToWorkspace(ctx, sessionId, dshHome) {
  const registry = resolveWorkspaceRegistry(ctx);
  if (!registry) return { ok: false, error: '当前部署没有工作区注册表（workspaceRegistry）' };
  const workspaces = registry.list();
  for (const workspace of workspaces) {
    const ids = workspace.sessionIds ?? [];
    if (ids.includes(sessionId)) return { ok: true, workspace: workspace.path, already: true };
  }
  // 按会话头里的 cwd 找目标工作区
  let cwd = null;
  try {
    const file = discoverSessions(dshHome).find((s) => s.id === sessionId)?.file;
    cwd = file ? readLog(file).records[0]?.cwd ?? null : null;
  } catch {
    cwd = null;
  }
  let target = cwd ? workspaces.find((w) => samePath(w.path, cwd)) : undefined;
  // 路径大小写/Git 软链等差异交给注册表自己做规范化匹配
  if (!target && cwd && typeof registry.resolveByPath === 'function') {
    try {
      target = await registry.resolveByPath(cwd);
    } catch {
      /* 找不到就继续走新建 */
    }
  }
  let createdWorkspace = false;
  if (!target && cwd) {
    // 目标工作区不存在：建目录并用官方 API 新建一个工作区（导入批量会话时不用先手工建工作区）
    try {
      const ensured = await ensureWorkspaceAtPath(registry, cwd, path.basename(cwd), { createDirs: true });
      target = ensured.workspace;
      createdWorkspace = ensured.created;
    } catch (error) {
      return { ok: false, error: `创建工作区失败（${cwd}）：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!target) return { ok: false, error: `找不到与会话 cwd 匹配的工作区（cwd=${cwd ?? '未知'}）` };
  try {
    await target.attachSession(sessionId);
    return { ok: true, workspace: target.path, already: false, createdWorkspace };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 把所有会话（或 cwd 等于指定路径的会话）批量挂进各自/指定的工作区。
 * 用于导入后侧边栏仍显示「未分组」的补救：不需要逐个 attach。
 * @param ctx - Host 上下文
 * @param dshHome - DSH home
 * @param {object} [options]
 * @param {string} [options.cwd] - 只处理 cwd 等于该路径的会话（缺省=所有会话）
 * @param {boolean} [options.dryRun]
 */
async function attachAllSessions(ctx, dshHome, options = {}) {
  const registry = resolveWorkspaceRegistry(ctx);
  if (!registry) return { ok: false, error: '当前部署没有工作区注册表（workspaceRegistry）' };
  const onlyCwd = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : null;
  const sessions = discoverSessions(dshHome);
  let attached = 0;
  let already = 0;
  let skipped = 0;
  const failed = [];
  const touched = [];
  for (const s of sessions) {
    let cwd = null;
    try {
      cwd = readLog(s.file).records[0]?.cwd ?? null;
    } catch {
      cwd = null;
    }
    if (!cwd || (onlyCwd && !samePath(cwd, onlyCwd))) {
      skipped += 1;
      continue;
    }
    if (options.dryRun) {
      const inAny = registry.list().some((w) => (w.sessionIds ?? []).includes(s.id));
      if (inAny) already += 1;
      else attached += 1;
      continue;
    }
    const r = await attachSessionToWorkspace(ctx, s.id, dshHome);
    if (!r.ok) failed.push({ id: s.id, error: r.error });
    else {
      touched.push(s.id);
      if (r.already) already += 1;
      else attached += 1;
    }
  }
  const listRefresh = !options.dryRun && touched.length ? await announceSessionList(ctx, touched) : null;
  return { ok: true, scanned: sessions.length, cwd: onlyCwd, attached, already, skipped, failedCount: failed.length, failedSample: failed.slice(0, 10), listRefresh };
}

/**
 * 用 DSH 官方 workspaceRegistry.unarchiveSession() 批量取消归档。
 * 只处理明确列出的 session ID；不在归档集合里的 ID 会被跳过。
 * @param ctx - Host 上下文
 * @param {string[]} sessionIds - 要取消归档的会话 ID
 * @param {{dryRun?: boolean}} [options]
 */
async function unarchiveSessions(ctx, sessionIds, options = {}) {
  const registry = resolveWorkspaceRegistry(ctx);
  if (!registry) return { ok: false, error: '当前部署没有工作区注册表（workspaceRegistry）' };
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id)).filter(Boolean))];
  const archived = new Set(registry.archivedSessionIds ?? []);
  const targets = ids.filter((id) => archived.has(id));
  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      requested: ids.length,
      unarchived: targets.length,
      skipped: ids.length - targets.length,
      failedCount: 0,
      sessionIds: targets,
    };
  }
  let unarchived = 0;
  const failed = [];
  for (const id of targets) {
    try {
      await registry.unarchiveSession(id);
      unarchived++;
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    ok: true,
    dryRun: false,
    requested: ids.length,
    unarchived,
    skipped: ids.length - targets.length,
    failedCount: failed.length,
    failedSample: failed.slice(0, 10),
  };
}

/**
 * 猜一个"本机可写的工作区"作为导入默认值：优先 DSH 自己的默认工作区，
 * 其次用户主目录。仅用于界面预填，不会被自动套用。
 * @param {string} dshHome
 * @returns {string}
 */
function defaultTargetCwd(dshHome) {
  try {
    const file = path.join(dshHome, 'storages', 'workspace.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const id = data?.global?.defaultWorkspaceId;
    const record = id ? data?.tables?.workspaces?.[id] : null;
    if (record?.path && path.isAbsolute(record.path)) return record.path;
    for (const item of Object.values(data?.tables?.workspaces ?? {})) {
      if (item?.path && path.isAbsolute(item.path)) return item.path;
    }
  } catch {
    /* 读不到就用主目录 */
  }
  return os.homedir();
}

/** 运行时诊断信息，供 `/pack doctor` 自检使用。 */
const diagnostics = { route: { connection: false, registered: false, injected: false, error: null }, startedAt: Date.now() };

/**
 * 取得 client-connection 服务。不同部署/版本暴露方式不同，这里逐个尝试，
 * 任何一步失败都当作"该部署没有此能力"，而不是让插件整体激活失败。
 * @param ctx - Host 插件上下文
 * @returns 带 fetch.register 的 connection 服务，或 null
 */
function resolveConnection(ctx) {
  const attempts = [() => (typeof ctx?.get === 'function' ? ctx.get('connection') : null), () => Reflect.get(ctx, 'connection')];
  for (const attempt of attempts) {
    try {
      const candidate = attempt();
      if (candidate && typeof candidate.fetch?.register === 'function') return candidate;
    } catch {
      /* 服务未挂载：继续尝试下一种取值方式 */
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const cfg = { ...Config({}), ...config };
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  /** 原工作区在本机不存在时的兜底工作区：配置优先，否则由 DSH 的默认工作区推导。 */
  const fallbackCwd = () => (cfg.defaultWorkspace && cfg.defaultWorkspace.trim() ? cfg.defaultWorkspace.trim() : defaultWorkspacePath(dshHome));
  const active = new Set();

  /** 还原后合并工作区状态（具体实现在 workspace-merge.js，便于测试）。 */
  const attachRestored = async (report) => mergeRestoredWorkspaceState(report, {
    registry: resolveWorkspaceRegistry(ctx),
    attachLegacy: (sessionId) => attachSessionToWorkspace(ctx, sessionId, dshHome),
    createWorkspaceDirs: cfg.createWorkspaceDirs,
  });

  /**
   * 还原完成后的统一收尾：
   * 1. 把写好的会话适配到当前宿主可用模型（原路由不可用时自动切，不再要求用户手动选模型）；
   * 2. 合并 workspace 状态。
   *
   * 两步失败都只记警告，不影响已经写盘的会话日志。
   */
  const finalizeRestored = async (report) => {
    if (report.dryRun || !report.restored?.length) return;
    try {
      const modelReport = await adaptSessionModels(ctx, {
        dshHome,
        sessionIds: report.restored.map((item) => item.id),
        dryRun: false,
      });
      report.modelAdaptation = modelReport;
      if (modelReport.warnings?.length) {
        report.warnings.push(...modelReport.warnings.map((w) => `模型适配提示：${w}`));
      }
    } catch (error) {
      report.warnings.push(`模型适配失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const notes = await attachRestored(report);
    if (notes.length) report.warnings.push(...notes.map((n) => `合并工作区失败：${n}`));
    try {
      const listRefresh = await announceSessionList(ctx, report.restored.map((item) => item.id));
      report.listRefresh = listRefresh;
      if (!listRefresh.ok) report.warnings.push(`会话列表刷新失败：${listRefresh.error ?? '未知错误'}`);
    } catch (error) {
      report.warnings.push(`会话列表刷新失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const track = (promise) => {
    active.add(promise);
    const retire = () => active.delete(promise);
    promise.then(retire, retire);
    return promise;
  };

  async function runPack({ sessionIds, workspace, includeJsonl, includeMedia, outDir, name: zipName }) {
    const r = pack({
      dshHome,
      sessionIds,
      workspace,
      outDir: outDir ?? cfg.outDir,
      includeMarkdown: cfg.includeMarkdown,
      includeLog: cfg.includeLog,
      includeJsonl: includeJsonl ?? cfg.includeJsonl,
      includeMedia: includeMedia ?? cfg.includeMedia,
      compressionLevel: cfg.compressionLevel,
      name: zipName,
    });
    if (cfg.revealInFinder) reveal(r.zipPath);
    return r;
  }

  async function runRestore({ zipPath, overwrite, dryRun, targetCwd, targetRoot }) {
    const report = await restore({
      zipPath,
      dshHome,
      overwrite,
      dryRun,
      targetCwd,
      targetRoot,
      createWorkspaceDirs: cfg.createWorkspaceDirs,
      fallbackCwd: fallbackCwd(),
    });
    await finalizeRestored(report);
    return report;
  }

  // ---------------------------------------------------------------- /pack
  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'pack',
        description: '打包会话为 ZIP（含 workspace.json 快照），或从 ZIP 还原会话并合并工作区状态',
        input: { hint: '[all|workspace|attach-all [<工作区路径>]|adapt-models [--dry-run]|<会话id>|list|peek <zip>|restore <zip> [--target-root <目录>] [--overwrite]]' },
        handler: (invocation) => track(handleCommand(invocation, { dshHome, cfg, runPack, runRestore })),
      }),
    'session-pack: command',
  );

  // ---------------------------------------------------------------- tools
  ctx.tools.register(
    defineTool({
      name: 'pack_sessions',
      description:
        'Package DSH session logs into one ZIP for upload. The archive contains, per session, a readable transcript.md, the lossless original session.v4.jsonl.zstd, meta.json, plus referenced images under media/, index.md/index.json, and a filtered workspace.json workspace-state snapshot at the root. Use scope "session" with a sessionId prefix, "workspace" for the current workspace, or "all" for every session.',
      parameters: {
        scope: { type: 'string', enum: ['session', 'workspace', 'all'], required: true, description: 'What to package.' },
        sessionId: { type: 'string', description: 'Session id or unique id prefix; required for scope=session.' },
        workspacePath: { type: 'string', description: 'Workspace directory for scope=workspace; defaults to the most recently active session\'s cwd.' },
        includeJsonl: { type: 'boolean', description: 'Also include decompressed session JSONL inside the ZIP (about 4x the original size).' },
        includeMedia: { type: 'boolean', description: 'Include referenced images/attachments. Defaults to true.' },
        outDir: { type: 'string', description: 'Output directory; defaults to ~/Downloads/dsh-session-pack.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            zipPath: { type: 'string', required: true },
            bytes: { type: 'number', required: true },
            sessions: { type: 'number', required: true },
            records: { type: 'number', required: true },
            mediaCopied: { type: 'number' },
            sourceBytes: { type: 'number' },
            titles: { type: 'array', items: { type: 'string' } },
            workspaceSnapshot: { type: 'boolean' },
            workspaceCount: { type: 'number' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `打包完成：${value.sessions} 个会话${value.workspaceSnapshot ? `、${value.workspaceCount} 个 workspace` : ''} → ${value.zipPath}（${value.bytes} bytes）` }],
      },
      execute: async (args) => {
        const scope = args.scope;
        let sessionIds;
        let workspace;
        if (scope === 'session') {
          if (!args.sessionId) throw new Error('scope=session 需要 sessionId');
          const matches = matchSessions(dshHome, args.sessionId);
          if (!matches.length) throw new Error(`找不到会话：${args.sessionId}`);
          sessionIds = matches.map((m) => m.id);
        } else if (scope === 'workspace') {
          const cwd = args.workspacePath ?? sessionCwd(dshHome, latestSession(dshHome)?.id) ?? null;
          if (!cwd) throw new Error('无法确定工作区，请传 workspacePath');
          workspace = projectKey(cwd);
        }
        const r = await runPack({ sessionIds, workspace, includeJsonl: args.includeJsonl, includeMedia: args.includeMedia, outDir: args.outDir });
        return {
          zipPath: r.zipPath,
          bytes: r.bytes,
          sessions: r.sessions,
          records: r.records,
          mediaCopied: r.mediaCopied,
          sourceBytes: r.sourceBytes,
          titles: (r.titles ?? []).slice(0, 20),
          workspaceSnapshot: r.workspaceSnapshot === true,
          workspaceCount: r.workspaceCount ?? 0,
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'attach_session',
      description:
        'Attach an imported session to the registered workspace whose path equals the session header cwd, using the Workspace registry API (which also validates the log through DSH\'s own reader). Use it after importing a session from another tool so it appears in the sidebar.',
      parameters: {
        sessionId: { type: 'string', required: true, description: 'Session id to attach.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => {
        const result = await attachSessionToWorkspace(ctx, args.sessionId, dshHome);
        if (result.ok) result.listRefresh = await announceSessionList(ctx, [args.sessionId]);
        return result;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'attach_all_sessions',
      description:
        'Attach many sessions to their workspace at once (create the workspace if its cwd has none). Use it after a bulk ZIP restore when the sessions show up under "未分组": pass cwd to limit to sessions restored into that workspace, or omit it for every session.',
      parameters: {
        cwd: { type: 'string', description: 'Only attach sessions whose header cwd equals this path.' },
        dryRun: { type: 'boolean', description: 'Report what would happen without attaching.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => attachAllSessions(ctx, dshHome, { cwd: args.cwd, dryRun: args.dryRun === true }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'unarchive_sessions',
      description:
        'Remove sessions from the DSH workspace archive set through the official workspaceRegistry.unarchiveSession() API. Pass explicit session IDs; this is intended for recovering sessions archived by an earlier import. IDs that are not currently archived are skipped. This does not attach sessions to workspaces.',
      parameters: {
        sessionIds: { type: 'array', items: { type: 'string' }, required: true, description: 'Explicit session IDs to unarchive.' },
        dryRun: { type: 'boolean', description: 'Report which IDs would be unarchived without writing.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => unarchiveSessions(ctx, args.sessionIds, { dryRun: args.dryRun === true }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'adapt_session_models',
      description:
        'Adapt session model routes to the current DSH host. For each selected local session it compares the session\'s effective provider/model with the models currently available on this host and, when the original route is not available, records a fallback selection (target default first). Cold sessions get an appended model/selection event; idle live sessions use the Agent model API; running live sessions are skipped. Existing route choices are preserved when still available. Credentials are inspected through the LLM service and never logged.',
      parameters: {
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Optional session IDs to inspect; omit to scan all local sessions.' },
        dryRun: { type: 'boolean', description: 'Report planned adaptations without writing session logs or calling Agent.model.select().' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => adaptSessionModels(ctx, {
        dshHome,
        sessionIds: args.sessionIds,
        dryRun: args.dryRun === true,
      }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'pack_diagnostics',
      description:
        'Report whether the session-pack plugin registered its browser routes and where it writes files: plugin version, DSH home, output directory, whether the connection service was found, whether /api/session.pack and /api/session.unpack are registered, and the session count. Optionally pass sessionId to compare the live Session header, the persisted Session header, and the workspace registry cache. Use it to diagnose a GUI button that does nothing or a session that cannot be attached after its log was edited.',
      parameters: {
        sessionId: { type: 'string', description: 'Optional session id to probe live, persisted, and workspace-cached headers.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => {
        const result = {
          version: PLUGIN_VERSION,
          dshHome,
          outDir: cfg.outDir,
          connection: diagnostics.route.connection ? 'available' : 'missing',
          injectRan: diagnostics.route.injected,
          routes: {
            [PACK_ROUTE]: diagnostics.route.registered,
            [UNPACK_ROUTE]: diagnostics.route.registered,
            [PACK_ALL_ROUTE]: diagnostics.route.registered,
            [INFO_ROUTE]: diagnostics.route.registered,
          },
          routeError: diagnostics.route.error,
          clientBundle: fs.existsSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'client.js')),
          sessions: discoverSessions(dshHome).length,
          zstdCompress: typeof zlib.zstdCompressSync === 'function' ? 'native' : 'raw-block-fallback',
          platform: process.platform,
        };
        if (args.sessionId) {
          const id = String(args.sessionId);
          try {
            const sessions = ctx.get('sessions');
            const live = sessions?.get?.(id);
            const persistence = ctx.get('sessionPersistence');
            let stored = null;
            if (persistence?.list) {
              const snapshots = await persistence.list();
              stored = snapshots.find((item) => item?.header?.id === id || item?.id === id) ?? null;
            }
            const registry = resolveWorkspaceRegistry(ctx);
            result.sessionProbe = {
              id,
              live: Boolean(live),
              liveHeader: live?.header ?? null,
              persistedFound: Boolean(stored),
              persistedHeader: stored?.header ?? null,
              persistedLocation: stored?.location ?? null,
              persistedFormatStatus: stored?.formatStatus ?? null,
              workspaceMemberships: registry
                ? registry
                    .list()
                    .filter((workspace) => (workspace.sessionIds ?? []).includes(id))
                    .map((workspace) => ({ id: workspace.id, path: workspace.path, title: workspace.title }))
                : null,
            };
          } catch (error) {
            result.sessionProbe = { id, error: error instanceof Error ? error.message : String(error) };
          }
        }
        return result;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'restore_sessions',
      description:
        'Restore DSH sessions from a ZIP produced by pack_sessions (or by the built-in /export). Writes session logs back into $DSH_HOME/sessions with DSH\'s own path derivation, restores referenced images into the attachment store, and reports conflicts. Existing sessions are skipped unless overwrite is true. If the ZIP contains workspace.json, the packaged workspace membership is merged into the current DSH workspace registry; existing local session state wins. Pass targetRoot to recreate each original workspace under that root directory.',
      parameters: {
        zipPath: { type: 'string', required: true, description: 'Absolute path to the ZIP.' },
        overwrite: { type: 'boolean', description: 'Replace sessions that already exist locally.' },
        dryRun: { type: 'boolean', description: 'Report what would happen without writing.' },
        targetRoot: { type: 'string', description: 'Optional target root directory. Each original session/workspace cwd is mapped to targetRoot/<last cwd segment> and restored as a separate workspace.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            restored: { type: 'number', required: true },
            skipped: { type: 'number', required: true },
            failed: { type: 'number', required: true },
            attachmentsCopied: { type: 'number' },
            workspaces: { type: 'array', items: { type: 'string' } },
            details: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.details }],
      },
      execute: async (args) => {
        const r = await runRestore({ zipPath: args.zipPath, overwrite: args.overwrite, dryRun: args.dryRun, targetRoot: args.targetRoot });
        return {
          restored: r.restored.length,
          skipped: r.skipped.length,
          failed: r.failed.length,
          attachmentsCopied: r.attachments.copied,
          workspaces: r.workspaces,
          details: summarizeRestore(r),
        };
      },
    }),
  );

  // ---------------------------------------------------------------- 浏览器下载路由
  // 客户端菜单项点击后先 HEAD 预检，再由浏览器下载管理器取 GET。
  // `connection` 只在 Web/Desktop 部署里存在，其它部署只是没有这个入口。
  const routeState = diagnostics.route;
  /** 真正挂载两条路由；connection 就绪后才会被调用。 */
  const registerRoutes = (scope) => {
    const connection = scope?.connection ?? resolveConnection(scope ?? ctx);
    if (!connection) {
      routeState.error = 'connection 未就绪';
      return;
    }
    routeState.connection = true;
    connection.fetch.register({
      path: PACK_ROUTE,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => packHttpResponse(request, { cfg, dshHome }),
    });
    connection.fetch.register({
      path: UNPACK_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => unpackHttpResponse(request, { cfg, dshHome, fallbackCwd: fallbackCwd(), finalizeRestored }),
    });
    connection.fetch.register({
      path: INFO_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () =>
        new Response(
          JSON.stringify({
            version: PLUGIN_VERSION,
            zstd: typeof zlib.zstdCompressSync === 'function' ? 'native' : 'raw-block',
            routes: [PACK_ROUTE, UNPACK_ROUTE, PACK_ALL_ROUTE, REPAIR_ROUTE],
            outDir: cfg.outDir,
            dshHome,
            defaultTargetCwd: defaultTargetCwd(dshHome),
            fallbackCwd: fallbackCwd(),
          }),
          { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
        ),
    });
    connection.fetch.register({
      path: PACK_ALL_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => packAllResponse(request, { cfg, dshHome }),
    });
    connection.fetch.register({
      path: REPAIR_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => repairResponse(request, { dshHome }),
    });
    routeState.registered = true;
    routeState.error = null;
  };

  // connection 属于 Web/Desktop 部署的服务；apply 执行时它可能还没就绪，
  // 因此用 ctx.inject 等它就绪后再注册，而不是在 apply 时一次性取值。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.effect(
        () =>
          ctx.inject(['connection'], (scoped) => {
            routeState.injected = true;
            try {
              registerRoutes(scoped);
            } catch (error) {
              routeState.error = error instanceof Error ? error.message : String(error);
            }
          }),
        'session-pack: routes',
      );
    } else {
      registerRoutes(ctx);
    }
  } catch (error) {
    routeState.error = error instanceof Error ? error.message : String(error);
  }

  // CLI import 的跨进程收尾：CLI 把“已导入的会话 id”写进 DSH_HOME 的 inbox，
  // 这里用 Host 的 sessionController / workspaceRegistry 完成挂载并通知已连接
  // 的 DSH 客户端。仅写日志文件不会让 DSH 0.3 的侧栏即时出现会话。
  const notifyWarn = (message) => {
    const text = typeof message === 'string' ? message : message instanceof Error ? message.message : String(message);
    try {
      ctx.logger?.warn?.(`session-pack: ${text}`);
    } catch {
      try {
        console.warn(`session-pack: ${text}`);
      } catch {
        /* 日志失败不应影响导入 */
      }
    }
  };
  let notifyRunning = false;
  let notifyAgain = false;
  const runNotifyInbox = async () => {
    if (notifyRunning) {
      notifyAgain = true;
      return;
    }
    notifyRunning = true;
    try {
      do {
        notifyAgain = false;
        await processSessionRefreshInbox(dshHome, {
          attach: async (sessionId) => {
            const result = await attachSessionToWorkspace(ctx, sessionId, dshHome);
            if (!result.ok) throw new Error(result.error || 'attach failed');
          },
          announce: (ids) => announceSessionList(ctx, ids),
          warn: notifyWarn,
        });
      } while (notifyAgain);
    } catch (error) {
      notifyWarn(error);
    } finally {
      notifyRunning = false;
    }
  };
  try {
    fs.mkdirSync(sessionRefreshInboxDir(dshHome), { recursive: true });
  } catch (error) {
    notifyWarn(error);
  }
  const notifyTimer = setInterval(() => {
    void runNotifyInbox();
  }, 500);
  if (typeof notifyTimer.unref === 'function') notifyTimer.unref();
  ctx.effect(() => () => clearInterval(notifyTimer), 'session-pack: refresh inbox');
  // 处理上一次 Host 进程遗留的通知，例如刚执行过 CLI import 但旧 Host 尚未重启。
  void runNotifyInbox();

  // 插件卸载时等待在跑的任务收敛
  ctx.effect(() => () => Promise.allSettled([...active]));
}

/**
 * 修复会话日志：把"第一帧不是单行 header"的文件按 DSH 规则重新分帧。
 * @param request - Fetch Request（可选 JSON：dryRun）
 * @param deps - DSH 数据目录
 */
async function repairResponse(request, { dshHome }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  const body = await request.json().catch(() => ({}));
  try {
    const report = repairSessionLogs({ dshHome, dryRun: body?.dryRun === true });
    return json({
      ok: true,
      scanned: report.scanned,
      broken: report.broken.length,
      repaired: report.repaired.length,
      failed: report.failed.length,
      dryRun: report.dryRun,
      details: [...report.broken.map((b) => `损坏：${b.id} — ${b.reason}`), ...report.failed.map((f) => `失败：${f.id} — ${f.reason}`)].slice(0, 20),
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

/** 在 worker 线程里跑打包，避免阻塞 Host 主进程。 */
function packInWorker(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pack-worker.js', import.meta.url), { workerData: { options } });
    const done = (fn, value) => {
      worker.removeAllListeners();
      worker.terminate().catch(() => {});
      fn(value);
    };
    worker.once('message', (message) => {
      if (message?.ok) done(resolve, message.result);
      else done(reject, new Error(message?.error ?? 'worker 未返回结果'));
    });
    worker.once('error', (error) => done(reject, error));
    worker.once('exit', (code) => {
      if (code !== 0) done(reject, new Error(`打包 worker 退出码 ${code}`));
    });
  });
}

/**
 * 一键导出全部会话：在 worker 里打包到输出目录，返回路径与统计。
 * 不把 ZIP 经浏览器传输——全量包可能有数百 MB，写盘 + Finder 定位更实际。
 * @param request - Fetch Request（可选 JSON：includeMedia / includeJsonl）
 * @param deps - 插件配置与 DSH 数据目录
 */
async function packAllResponse(request, { cfg, dshHome }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  const body = await request.json().catch(() => ({}));
  const startedAt = Date.now();
  try {
    const result = await packInWorker({
      dshHome,
      outDir: cfg.outDir,
      includeMarkdown: cfg.includeMarkdown,
      includeLog: cfg.includeLog,
      includeJsonl: body?.includeJsonl === true,
      includeMedia: body?.includeMedia !== false,
      compressionLevel: cfg.compressionLevel,
    });
    if (cfg.revealInFinder) reveal(result.zipPath);
    return json({
      ok: true,
      zipPath: result.zipPath,
      sessions: result.sessions,
      records: result.records,
      bytes: result.bytes,
      mediaCopied: result.mediaCopied,
      workspaceSnapshot: result.workspaceSnapshot === true,
      workspaceCount: result.workspaceCount ?? 0,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

/**
 * 导入会话：接受 JSON `{ zipPath, overwrite }`（Host 本机路径），
 * 或直接把 ZIP 字节作为请求体上传。两种方式共用同一个 restore 实现。
 * @param request - Fetch Request
 * @param deps - 插件配置与 DSH 数据目录
 * @returns 描述还原结果的 JSON Response
 */
async function unpackHttpResponse(request, { cfg, dshHome, fallbackCwd, finalizeRestored }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  const summarize = (r) => ({
    ok: r.failed.length === 0 || r.restored.length > 0,
    restored: r.restored.length,
    skipped: r.skipped.length,
    failed: r.failed.length,
    attachments: r.attachments.copied,
    workspaces: r.workspaces,
    workspaceMerge: r.workspaceMerge ?? null,
    modelAdaptation: r.modelAdaptation ?? null,
    listRefresh: r.listRefresh ?? null,
    detail: summarizeRestore(r),
    items: r.restored.slice(0, 50).map((x) => ({ id: x.id, cwd: x.cwd, replaced: x.replaced })),
  });

  const contentType = request.headers.get('content-type') ?? '';
  try {
    if (contentType.includes('application/json')) {
      const body = await request.json().catch(() => null);
      if (!body?.zipPath) return json({ ok: false, error: '缺少 zipPath' }, 400);
      const r = await restore({
        zipPath: body.zipPath,
        dshHome,
        overwrite: body.overwrite === true,
        dryRun: body.dryRun === true,
        targetCwd: typeof body.targetCwd === 'string' && body.targetCwd.trim() ? body.targetCwd.trim() : undefined,
        targetRoot: typeof body.targetRoot === 'string' && body.targetRoot.trim() ? body.targetRoot.trim() : undefined,
        fallbackCwd,
        createWorkspaceDirs: cfg.createWorkspaceDirs,
      });
      await finalizeRestored(r);
      return json(summarize(r));
    }
    // 二进制上传：先落盘再还原，避免把整包留在内存里
    const bytes = Buffer.from(await request.arrayBuffer());
    if (!bytes.length) return json({ ok: false, error: '请求体为空' }, 400);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unpack-'));
    const file = path.join(work, 'upload.zip');
    const uploadParams = new URL(request.url).searchParams;
    const overwrite = uploadParams.get('overwrite') === '1';
    const uploadTargetCwd = uploadParams.get('targetCwd') ?? undefined;
    const uploadTargetRoot = uploadParams.get('targetRoot') ?? undefined;
    try {
      fs.writeFileSync(file, bytes);
      const r = await restore({
        zipPath: file,
        dshHome,
        overwrite,
        targetCwd: uploadTargetCwd,
        targetRoot: uploadTargetRoot,
        fallbackCwd,
        createWorkspaceDirs: cfg.createWorkspaceDirs,
      });
      await finalizeRestored(r);
      return json(summarize(r));
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

/**
 * 把一个会话打成 ZIP 并以流的形式返回给浏览器。
 * 产物写在临时目录，流结束后清理；HEAD 只回报是否可用，不产生包体。
 * @param request - Fetch Request
 * @param deps - 插件配置与 DSH 数据目录
 * @returns Fetch Response
 */
async function packHttpResponse(request, { cfg, dshHome }) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return new Response('missing sessionId query parameter', { status: 400 });
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return new Response('invalid sessionId', { status: 400 });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pack-route-'));
  const cleanup = () => fs.rmSync(work, { recursive: true, force: true });
  try {
    const result = pack({
      dshHome,
      sessionIds: [sessionId],
      outDir: work,
      includeMarkdown: cfg.includeMarkdown,
      includeLog: cfg.includeLog,
      includeJsonl: false,
      includeMedia: cfg.includeMedia,
      compressionLevel: cfg.compressionLevel,
      name: 'session',
    });
    const filename = `dsh-session-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`;
    const headers = {
      'content-type': 'application/zip',
      'content-length': String(fs.statSync(result.zipPath).size),
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    };
    if (request.method === 'HEAD') {
      cleanup();
      return new Response(null, { status: 200, headers });
    }
    const stream = fs.createReadStream(result.zipPath);
    stream.on('close', cleanup);
    stream.on('error', cleanup);
    return new Response(Readable.toWeb(stream), { status: 200, headers });
  } catch (error) {
    cleanup();
    return new Response(`pack failed: ${error instanceof Error ? error.message : String(error)}`, { status: 500 });
  }
}

function matchSessions(dshHome, needle) {
  const all = discoverSessions(dshHome);
  const exact = all.filter((s) => s.id === needle);
  if (exact.length) return exact;
  const prefixed = all.filter((s) => s.id.startsWith(needle) || s.id.startsWith(`session-${needle}`));
  if (prefixed.length) return prefixed;
  return all.filter((s) => s.slug.includes(needle));
}

async function handleCommand(invocation, { dshHome, cfg, runPack, runRestore }) {
  const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const flags = new Set();
  const words = [];
  const optionValues = new Map();
  const valueOptions = new Set(['--target-root', '--target-cwd']);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (valueOptions.has(token)) {
      if (i + 1 < tokens.length) optionValues.set(token, tokens[++i]);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 0 && valueOptions.has(token.slice(0, eq))) {
      optionValues.set(token.slice(0, eq), token.slice(eq + 1));
      continue;
    }
    if (token.startsWith('--')) flags.add(token);
    else words.push(token);
  }
  const sub = (words[0] ?? '').toLowerCase();

  try {
    if (sub === 'attach-all' || sub === 'adopt') {
      const target = words[1];
      const r = await attachAllSessions(ctx, dshHome, target ? { cwd: target } : {});
      if (!r.ok) return fail(r.error);
      const lines = [`扫描 ${r.scanned} 个会话：新挂载 ${r.attached}，已在工作区 ${r.already}，跳过 ${r.skipped}，失败 ${r.failedCount}`];
      if (r.listRefresh?.announced) lines.push(`会话列表已通知刷新：${r.listRefresh.announced} 个`);
      for (const f of r.failedSample) lines.push(`  ✗ ${f.id} — ${f.error}`);
      return ok(lines.join('\n'));
    }
    if (sub === 'adapt-models' || sub === 'adapt') {
      const r = await adaptSessionModels(ctx, { dshHome, dryRun: flags.has('--dry-run') });
      if (!r.ok) return fail(r.error);
      const lines = [
        `扫描 ${r.scanned} 个会话：${r.dryRun ? '可适配' : '已适配'} ${r.adapted}，保持 ${r.unchanged}，跳过 ${r.skipped}，未解决 ${r.unresolved}，失败 ${r.failed}`,
      ];
      if (r.environment?.defaultSelection) {
        lines.push(`目标默认模型：${r.environment.defaultSelection.provider}/${r.environment.defaultSelection.model}`);
      }
      for (const w of r.warnings.slice(0, 8)) lines.push(`  ⚠ ${w}`);
      return ok(lines.join('\n'));
    }

    if (sub === 'attach') {
      const target = words[1];
      if (!target) return fail('用法：/pack attach <会话id>');
      const matches = matchSessions(dshHome, target);
      if (!matches.length) return fail(`找不到会话：${target}`);
      const lines = [];
      const touched = [];
      for (const m of matches.slice(0, 5)) {
        const result = await attachSessionToWorkspace(ctx, m.id, dshHome);
        if (result.ok) touched.push(m.id);
        lines.push(result.ok ? `✅ ${m.id} → ${result.workspace}${result.already ? '（本来就已挂载）' : ''}` : `❌ ${m.id} — ${result.error}`);
      }
      if (touched.length) {
        const notice = await announceSessionList(ctx, touched);
        if (notice.ok && !notice.unsupported) lines.push(`会话列表已通知刷新：${notice.announced} 个`);
        else if (!notice.ok) lines.push(`⚠️ 会话列表刷新失败：${notice.error ?? '未知错误'}`);
      }
      return ok(lines.join('\n'));
    }

    if (sub === 'repair' || sub === 'fix') {
      const report = repairSessionLogs({ dshHome, dryRun: flags.has('--dry-run') });
      const lines = [
        report.dryRun ? '（演练，未写入）' : '',
        `扫描 ${report.scanned} 个会话：损坏 ${report.broken.length} 个，修复 ${report.repaired.length} 个，失败 ${report.failed.length} 个`,
      ].filter(Boolean);
      for (const b of report.broken.slice(0, 8)) lines.push(`  · ${b.id} — ${b.reason}`);
      for (const f of report.failed.slice(0, 8)) lines.push(`  · 失败 ${f.id} — ${f.reason}`);
      return ok(lines.join('\n'));
    }

    if (sub === 'doctor') {
      const route = diagnostics.route;
      const clientPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'client.js');
      const lines = [
        '会话打包插件自检',
        `  插件版本: ${PLUGIN_VERSION}`,
        `  DSH_HOME: ${dshHome}`,
        `  输出目录: ${cfg.outDir}`,
        `  connection 服务: ${route.connection ? '可用' : '未找到'}`,
        `  下载路由 ${PACK_ROUTE}: ${route.registered ? '已注册' : '未注册'}${route.error ? `（${route.error}）` : ''}`,
        `  导入路由 ${UNPACK_ROUTE}: ${route.registered ? '已注册' : '未注册'}`,
        `  全量打包路由 ${PACK_ALL_ROUTE}: ${route.registered ? '已注册' : '未注册'}`,
        `  自检路由 ${INFO_ROUTE}: ${route.registered ? '已注册' : '未注册'}`,
        `  修复路由 ${REPAIR_ROUTE}: ${route.registered ? '已注册' : '未注册'}`,
        `  客户端 bundle: ${fs.existsSync(clientPath) ? clientPath : '缺失'}`,
        `  会话数: ${discoverSessions(dshHome).length}`,
      ];
      return ok(lines.join('\n'));
    }

    if (sub === 'list') {
      const zips = listZips(cfg.outDir);
      if (!zips.length) return ok(`目录里还没有压缩包：${cfg.outDir}`);
      const lines = zips.slice(0, 20).map((z) => `• ${z.name}（${fmtBytes(z.bytes)}）${new Date(z.mtime).toISOString().slice(0, 16).replace('T', ' ')}`);
      return ok([`${cfg.outDir} 下 ${zips.length} 个压缩包：`, ...lines].join('\n'));
    }

    if (sub === 'peek') {
      const target = words[1];
      if (!target) return fail('用法：/pack peek <压缩包路径>');
      const info = await listRestorable(target);
      if (info.source === 'index.json') {
        return ok(
          [
            `${target}`,
            `会话 ${info.sessions.length} 个，生成于 ${info.generatedAt ?? '-'}`,
            ...info.sessions.slice(0, 10).map((s) => `• ${s.title ?? '(无标题)'}  ${s.records ?? '?'} 条  ${s.cwd ?? ''}`),
            info.sessions.length > 10 ? `… 另外 ${info.sessions.length - 10} 个` : null,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
      return ok(`扫描到 ${info.sessions.length} 个会话日志：\n` + info.sessions.slice(0, 10).map((s) => `• ${s.file} → ${s.id ?? '?'}`).join('\n'));
    }

    if (sub === 'restore' || sub === 'unpack' || sub === 'import') {
      const target = words[1];
      if (!target) return fail('用法：/pack restore <压缩包路径> [--overwrite] [--dry-run] [--target-root <目录>] [--target-cwd <目录>]');
      const r = await runRestore({
        zipPath: target,
        overwrite: flags.has('--overwrite'),
        dryRun: flags.has('--dry-run'),
        targetCwd: optionValues.get('--target-cwd'),
        targetRoot: optionValues.get('--target-root'),
      });
      return r.failed.length && !r.restored.length ? fail(summarizeRestore(r)) : ok(summarizeRestore(r));
    }

    // ---- 打包
    const includeJsonl = flags.has('--raw') || flags.has('--jsonl') ? true : undefined;
    const includeMedia = flags.has('--no-media') ? false : undefined;

    if (sub === 'all') {
      const r = await runPack({ includeJsonl, includeMedia });
      return ok(summarizePack(r));
    }
    if (sub === 'workspace' || sub === 'ws') {
      const liveId = liveSessionId(invocation?.agent);
      const refId = liveId ?? latestSession(dshHome)?.id ?? null;
      const cwd = refId ? sessionCwd(dshHome, refId) : null;
      const r = await runPack({ workspace: cwd ? projectKey(cwd) : undefined, includeJsonl, includeMedia });
      return ok(`${cwd ? `工作区 ${cwd}\n` : ''}${summarizePack(r)}`);
    }
    if (sub) {
      const matches = matchSessions(dshHome, words[0]);
      if (!matches.length) return fail(`没有匹配的会话：${words[0]}（可用 /pack list 查看压缩包，或 /pack all）`);
      const r = await runPack({ sessionIds: matches.map((m) => m.id), includeJsonl, includeMedia });
      return ok(summarizePack(r));
    }

    const liveId = liveSessionId(invocation?.agent) ?? latestSession(dshHome)?.id ?? null;
    if (!liveId) return fail('没有找到可打包的会话');
    const r = await runPack({ sessionIds: [liveId], includeJsonl, includeMedia });
    return ok(summarizePack(r));
  } catch (error) {
    return fail(`打包失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * dsh-session-pack 的 Codex MCP server。
 *
 * Codex 插件（.codex-plugin/plugin.json + .mcp.json）可以把本文件提供的工具
 * 暴露给 Codex 对话；Codex 的插件体系没有 DSH 那样的 UI slot，所以这里用
 * MCP 工具而不是设置页按钮。
 *
 * 协议：MCP stdio（换行分隔的 JSON-RPC 2.0）。
 * 工具：list_dsh_sessions / pack_dsh_sessions / list_codex_sessions /
 *       export_dsh_session_to_codex / import_codex_session_to_dsh
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  discoverSessions,
  readLog,
  pack as packEngine,
  resolveDshHome,
  defaultWorkspacePath,
  sessionLogPath,
  encodeSessionLog,
  checkSessionLogFraming,
  listZips,
} from './lib/engine.js';
import { readSessions } from './lib/sources/index.js';
import { writeDshSession } from './lib/sources/to-dsh.js';
import { writeCodexSession, writeCodexRolloutFromRecords } from './lib/sources/to-codex.js';
import { decompressFrames } from './lib/engine.js';
import { ZipReader } from './lib/zip.js';

const VERSION = '1.10.0';
const DSH_HOME = () => resolveDshHome(process.env.DSH_HOME);
const CODEX_HOME = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));

const PLUGIN_CONFIG_FILE = () => path.join(CODEX_HOME(), 'dsh-session-pack.json');
function readPluginConfig() {
  try {
    return JSON.parse(fs.readFileSync(PLUGIN_CONFIG_FILE(), 'utf8'));
  } catch {
    return {};
  }
}
function writePluginConfig(patch) {
  const next = { ...readPluginConfig(), ...patch };
  fs.writeFileSync(PLUGIN_CONFIG_FILE(), JSON.stringify(next, null, 2) + '\n');
  return next;
}
/** 用户配置的默认工作区：环境变量 > 插件配置文件 > null。 */
function configuredWorkspace() {
  const value = process.env.DSH_DEFAULT_WORKSPACE ?? readPluginConfig().defaultWorkspace;
  return typeof value === 'string' && value.trim() ? path.resolve(value.trim()) : null;
}

// ---------------------------------------------------------------- 工具函数

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const jsonText = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true });

function sessionTitle(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'session/title' && typeof records[i].data?.title === 'string') return records[i].data.title;
  }
  const first = records.find((r) => r.type === 'user/message');
  const content = first?.data?.content ?? [];
  const t = Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : '';
  return (t || '').trim().slice(0, 60) || '(无标题)';
}

function describeSession(s, withTitle = true) {
  let title = '';
  let records = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let cwd = null;
  if (withTitle) {
    try {
      const r = readLog(s.file).records;
      records = r.length;
      title = sessionTitle(r);
      cwd = r[0]?.cwd ?? null;
      userMessages = r.filter((x) => x.type === 'user/message').length;
      assistantMessages = r.filter((x) => x.type === 'assistant/message').length;
    } catch (error) {
      title = `(读取失败: ${error.message})`;
    }
  }
  return { id: s.id, title, cwd, records, userMessages, assistantMessages, bytes: s.sizeBytes, updatedAt: new Date(s.mtimeMs).toISOString() };
}

function dshSessionsSorted() {
  return discoverSessions(DSH_HOME()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function findDshSession(ref) {
  const all = dshSessionsSorted();
  if (!ref) return null;
  const exact = all.find((s) => s.id === ref);
  if (exact) return exact;
  const matches = all.filter((s) => s.id.includes(ref) || s.id.endsWith(ref));
  return matches[0] ?? null;
}

function findCodexBin() {
  const candidates = [
    process.env.CODEX_BIN,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/MacOS/codex',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* 下一个 */
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['codex'], { encoding: 'utf8' });
  const found = (probe.stdout || '').trim().split(/\r?\n/)[0];
  if (found && probe.status === 0) return found;
  return null;
}

async function withSqlite(file, fn, { create = false } = {}) {
  if (create && !fs.existsSync(file)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    DatabaseSync = null;
  }
  if (!DatabaseSync) {
    // 老 Node 没有 node:sqlite：退到 sqlite3 命令行
    const sql = fn({
      get: (q) => sqliteCliGet(file, q),
      all: (q) => sqliteCliAll(file, q),
      run: (q) => sqliteCliRun(file, q),
      exec: (q) => sqliteCliRun(file, q),
    });
    return sql;
  }
  const db = new DatabaseSync(file);
  try {
    const api = {
      get: (q, params = []) => db.prepare(q).get(...params),
      all: (q, params = []) => db.prepare(q).all(...params),
      run: (q, params = []) => db.prepare(q).run(...params),
      exec: (q) => db.exec(q),
    };
    return fn(api);
  } finally {
    db.close();
  }
}

function sqliteCli(file, sql) {
  const r = spawnSync('sqlite3', [file, sql], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr || 'sqlite3 failed');
  return r.stdout;
}
function sqliteCliGet(file, q) {
  const out = sqliteCli(file, `.mode json\n${q}`).trim();
  if (!out) return undefined;
  try {
    return JSON.parse(out)[0];
  } catch {
    return undefined;
  }
}
function sqliteCliAll(file, q) {
  const out = sqliteCli(file, `.mode json\n${q}`).trim();
  if (!out) return [];
  try {
    return JSON.parse(out);
  } catch {
    return [];
  }
}
function sqliteCliRun(file, q) {
  sqliteCli(file, q);
}

const sqlQuote = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

function threadHistoryDb(codexHome) {
  try {
    const files = fs.readdirSync(codexHome).filter((f) => /^thread_history_\d+\.sqlite$/.test(f));
    if (!files.length) return null;
    files.sort((a, b) => Number(/(\d+)/.exec(b)?.[1] ?? 0) - Number(/(\d+)/.exec(a)?.[1] ?? 0));
    return path.join(codexHome, files[0]);
  } catch {
    return null;
  }
}

/** Codex 桌面端的线程列表读 state_5.sqlite 的 threads；rollout 必须先有这一行。 */
async function ensureThreadRow(codexHome, { id, rolloutPath, cwd, title, firstUserMessage, createdAtMs, historyMode = 'legacy' }) {
  const stateFile = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(stateFile)) return { ok: false, reason: '没有 state_5.sqlite（先启动一次 Codex Desktop）' };
  return withSqlite(stateFile, async (db) => {
    const existing = db.get('select id, history_mode from threads where id = ?', [id]);
    if (existing) {
      db.run(
        "update threads set history_mode = 'legacy', rollout_path = ?, cwd = ?, title = ?, first_user_message = ?, preview = ?, updated_at = ?, updated_at_ms = ? where id = ?",
        [rolloutPath, cwd, title, firstUserMessage, firstUserMessage, Math.floor(Date.now() / 1000), Date.now(), id],
      );
    } else {
      const tpl = db.get('select * from threads limit 1');
      if (!tpl) return { ok: false, reason: 'threads 表为空，无法克隆元数据模板' };
      const now = Date.now();
      const seconds = Math.floor(now / 1000);
      const row = {
        id,
        rollout_path: rolloutPath,
        created_at: Math.floor(createdAtMs / 1000),
        updated_at: seconds,
        source: tpl.source ?? 'vscode',
        model_provider: tpl.model_provider ?? 'openai',
        cwd,
        title,
        sandbox_policy: tpl.sandbox_policy ?? '{"type":"managed"}',
        approval_mode: tpl.approval_mode ?? 'on-request',
        tokens_used: 0,
        has_user_event: 0,
        archived: 0,
        cli_version: tpl.cli_version ?? '',
        first_user_message: firstUserMessage,
        memory_mode: tpl.memory_mode ?? 'enabled',
        model: tpl.model ?? null,
        reasoning_effort: tpl.reasoning_effort ?? null,
        created_at_ms: createdAtMs,
        updated_at_ms: now,
        thread_source: 'user',
        preview: firstUserMessage,
        recency_at: seconds,
        recency_at_ms: now,
        history_mode: historyMode,
        originator: tpl.originator ?? 'Codex Desktop',
        creator_user_id: tpl.creator_user_id ?? null,
        creator_account_id: tpl.creator_account_id ?? null,
      };
      const cols = Object.keys(row);
      db.run(`insert or replace into threads (${cols.join(',')}) values (${cols.map(() => '?').join(',')})`, cols.map((c) => row[c]));
    }
    // 重新迁移前必须清掉旧的线程历史，否则 migrate 会认为已经迁移过
    const historyFile = threadHistoryDb(codexHome);
    if (historyFile) {
      await withSqlite(historyFile, (h) => {
        for (const table of ['thread_items', 'thread_turns', 'thread_history_projection_state', 'thread_realtime_items']) {
          try {
            h.run(`delete from ${table} where thread_id = ?`, [id]);
          } catch {
            /* 表可能不存在 */
          }
        }
      });
    }
    return { ok: true, replaced: !!existing };
  });
}

/** 该 id 是否已经在 Codex 的 threads 表里。 */
async function threadExists(codexHome, id) {
  const stateFile = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(stateFile)) return false;
  return withSqlite(stateFile, (db) => !!db.get('select id from threads where id = ?', [id])).catch(() => false);
}

/** 读 ZIP 里的 DSH 会话日志（pack 的产物或 restore 用的包都能读）。 */
function readZipSessions(zipPath) {
  const reader = new ZipReader(zipPath);
  const out = [];
  for (const entry of reader.entries) {
    if (!/(\.jsonl\.zstd|\.jsonl)$/.test(entry.name)) continue;
    if (entry.name.startsWith('media/') || entry.name.includes('/media/')) continue;
    let buf;
    try {
      buf = reader.read(entry.name);
    } catch {
      continue;
    }
    let decoded;
    try {
      decoded = entry.name.endsWith('.zstd') ? decompressFrames(buf).text : buf.toString('utf8');
    } catch {
      continue;
    }
    let records;
    try {
      records = decoded.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    } catch {
      continue;
    }
    if (!records.length || records[0]?.type !== 'session' || typeof records[0]?.id !== 'string') continue;
    out.push({ entry: entry.name, records });
  }
  try {
    reader.close?.();
  } catch {
    /* ignore */
  }
  return out;
}

function runCodexMigrate(codexHome) {
  const bin = findCodexBin();
  if (!bin) return { ok: false, error: '找不到 Codex CLI（可设 CODEX_BIN 指向 codex 可执行文件）' };
  const r = spawnSync(bin, ['migrate-rollouts', '--apply'], {
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: 'utf8',
    timeout: 180000,
  });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.error) return { ok: false, error: `执行 codex 失败：${r.error.message}`, output };
  const busy = /skipped busy|active writer/i.test(output);
  return { ok: r.status === 0 && !busy, busy, error: busy ? '线程被 Codex 占用（正在界面打开）；退出 Codex 桌面端后重试' : r.status === 0 ? undefined : output || 'migrate failed', output };
}

async function threadSummary(codexHome, id) {
  const historyFile = threadHistoryDb(codexHome);
  if (!historyFile) return null;
  return withSqlite(historyFile, (h) => {
    const items = h.all('select item_type, count(*) as n from thread_items where thread_id = ? group by item_type', [id]);
    const turns = h.get('select count(*) as n from thread_turns where thread_id = ?', [id]);
    return {
      items: Object.fromEntries(items.map((x) => [x.item_type, x.n])),
      turns: turns?.n ?? 0,
    };
  }).catch(() => null);
}

/** 找到工作区并尽量把会话挂进去（直接改 workspace.json，带备份）。 */
/**
 * 确保 DSH 里存在指向 cwd 的工作区（没有就新建记录、建目录），返回工作区 id。
 * 不挂任何会话。
 */
function ensureWorkspaceRecord(cwd) {
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch (error) {
    return { ok: false, reason: `创建目录失败：${error.message}` };
  }
  const wsFile = path.join(DSH_HOME(), 'storages', 'workspace.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  } catch {
    return { ok: false, reason: '读不到 workspace.json' };
  }
  data.global ??= {};
  data.global.workspaceIds ??= [];
  data.tables ??= {};
  data.tables.workspaces ??= {};
  const workspaces = data.tables.workspaces;
  let id = Object.keys(workspaces).find((k) => workspaces[k]?.path === cwd);
  let created = false;
  if (!id) {
    id = crypto.randomUUID();
    const now = new Date().toISOString();
    workspaces[id] = { path: cwd, title: path.basename(cwd) || cwd, sessionIds: [], createdAt: now, updatedAt: now };
    if (!data.global.workspaceIds.includes(id)) data.global.workspaceIds.push(id);
    created = true;
    try {
      fs.copyFileSync(wsFile, `${wsFile}.bak-codex-${Date.now()}`);
      const tmp = `${wsFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, wsFile);
    } catch (error) {
      return { ok: false, reason: `写入 workspace.json 失败：${error.message}` };
    }
  }
  return { ok: true, id, workspace: cwd, created };
}

function attachToWorkspace(sessionId, cwd) {
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    /* 目录建不出来时下面的写入大概率也会失败，交给错误处理 */
  }
  const wsFile = path.join(DSH_HOME(), 'storages', 'workspace.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  } catch {
    return { attached: false, reason: '读不到 workspace.json' };
  }
  data.global ??= {};
  data.global.workspaceIds ??= [];
  data.tables ??= {};
  data.tables.workspaces ??= {};
  const workspaces = data.tables.workspaces;
  let id = Object.keys(workspaces).find((k) => workspaces[k]?.path === cwd);
  let createdWorkspace = false;
  if (!id) {
    // 目标工作区不存在：建一个（与 DSH 自己新建工作区的记录结构一致）
    id = crypto.randomUUID();
    const now = new Date().toISOString();
    workspaces[id] = { path: cwd, title: path.basename(cwd) || cwd, sessionIds: [], createdAt: now, updatedAt: now };
    if (!data.global.workspaceIds.includes(id)) data.global.workspaceIds.push(id);
    createdWorkspace = true;
  }
  const target = workspaces[id];
  target.sessionIds = Array.isArray(target.sessionIds) ? target.sessionIds : [];
  if (!target.sessionIds.includes(sessionId)) target.sessionIds.unshift(sessionId);
  target.updatedAt = new Date().toISOString();
  try {
    fs.copyFileSync(wsFile, `${wsFile}.bak-codex-${Date.now()}`);
    const tmp = `${wsFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, wsFile);
    return { attached: true, workspace: target.path, createdWorkspace };
  } catch (error) {
    return { attached: false, reason: `写入 workspace.json 失败：${error.message}` };
  }
}

// ---------------------------------------------------------------- 工具实现

const TOOLS = [
  {
    name: 'list_dsh_sessions',
    description: 'List DeepSeek Harness (DSH) sessions on this machine, newest first, with id, title, workspace, record/message counts. Use it before exporting a DSH session to Codex.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max sessions to return (default 15)' },
        query: { type: 'string', description: 'Filter by substring of id, title or cwd' },
      },
    },
  },
  {
    name: 'pack_dsh_sessions',
    description: 'Pack DSH sessions into a ZIP archive (transcript.md + original .jsonl.zstd + meta.json + media, plus index). Pack one session or all sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session id or unique prefix; omit to pack all sessions' },
        includeJsonl: { type: 'boolean', description: 'Include decompressed JSONL (default false)' },
        includeMedia: { type: 'boolean', description: 'Include attachments (default true)' },
        outDir: { type: 'string', description: 'Output directory (default ~/Downloads/dsh-session-pack)' },
      },
    },
  },
  {
    name: 'set_default_workspace',
    description: 'Set (or clear) the default workspace folder used by the import tools. Codex threads / DSH sessions imported without an explicit cwd land in this folder; the folder and the DSH workspace are created if missing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder to use as the default import workspace' },
        clear: { type: 'boolean', description: 'Clear the configured default workspace' },
      },
    },
  },
  {
    name: 'list_codex_sessions',
    description: 'List Codex rollout sessions available under CODEX_HOME/sessions, newest first. Use it before importing a Codex session into DSH.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
  },
  {
    name: 'export_dsh_session_to_codex',
    description: 'Export one DSH session into Codex as a new thread: writes the rollout, registers the thread metadata, and runs `codex migrate-rollouts --apply`. The thread appears in Codex after the app refreshes.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session id or unique prefix (use list_dsh_sessions to find it)' },
        title: { type: 'string', description: 'Optional Codex thread title; defaults to the DSH title' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'import_dsh_zip_to_codex',
    description: 'Import DSH session(s) directly from a ZIP archive (a pack produced by dsh-session-pack, containing session.v4.jsonl.zstd or .jsonl) into Codex as new threads: writes each rollout, registers its thread metadata, and runs `codex migrate-rollouts --apply`.',
    inputSchema: {
      type: 'object',
      properties: {
        zipPath: { type: 'string', description: 'Path to the ZIP archive (absolute, or relative to the working directory)' },
        replace: { type: 'boolean', description: 'Replace existing Codex threads with the same id (default false: skip them)' },
        cwd: { type: 'string', description: 'Workspace path stored on imported threads when the original cwd is missing on this machine (default: home directory)' },
      },
      required: ['zipPath'],
    },
  },
  {
    name: 'import_codex_session_to_dsh',
    description: 'Import one Codex session into DSH: reads the rollout, converts events (messages, reasoning, tool calls, tool results) into a DSH session log, and attaches it to a DSH workspace when possible.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Codex session UUID or prefix (use list_codex_sessions); omit for the newest session' },
        cwd: { type: 'string', description: 'Target DSH workspace path; defaults to the Codex cwd when it is a registered workspace, otherwise the DSH default workspace' },
        overwrite: { type: 'boolean', description: 'Overwrite an existing DSH session with the same id' },
      },
    },
  },
];

async function callTool(name, args = {}) {
  if (name === 'list_dsh_sessions') {
    const limit = Math.min(Number(args.limit ?? 15) || 15, 100);
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const all = dshSessionsSorted();
    const rows = [];
    for (const s of all) {
      if (rows.length >= limit && !query) break;
      const info = describeSession(s);
      if (query && ![info.id, info.title, info.cwd ?? ''].some((v) => v.toLowerCase().includes(query))) continue;
      rows.push(info);
      if (rows.length >= limit) break;
    }
    return jsonText({ dshHome: DSH_HOME(), total: all.length, sessions: rows });
  }

  if (name === 'pack_dsh_sessions') {
    if (args.sessionId) {
      const s = findDshSession(String(args.sessionId));
      if (!s) return fail(`找不到 DSH 会话：${args.sessionId}`);
      const r = packEngine({
        dshHome: DSH_HOME(),
        sessionIds: [s.id],
        outDir: args.outDir,
        includeJsonl: args.includeJsonl === true,
        includeMedia: args.includeMedia !== false,
      });
      return jsonText({ ok: true, zipPath: r.zipPath, bytes: r.bytes, sessions: r.sessions, records: r.records });
    }
    const r = packEngine({
      dshHome: DSH_HOME(),
      outDir: args.outDir,
      includeJsonl: args.includeJsonl === true,
      includeMedia: args.includeMedia !== false,
    });
    return jsonText({ ok: true, zipPath: r.zipPath, bytes: r.bytes, sessions: r.sessions, records: r.records });
  }

  if (name === 'set_default_workspace') {
    if (args.clear === true) {
      writePluginConfig({ defaultWorkspace: null });
      return jsonText({ ok: true, defaultWorkspace: null });
    }
    if (typeof args.path !== 'string' || !args.path.trim()) return fail('需要 path（默认工作区的文件夹路径）');
    const dir = path.resolve(args.path.trim());
    fs.mkdirSync(dir, { recursive: true });
    writePluginConfig({ defaultWorkspace: dir });
    const ensured = ensureWorkspaceRecord(dir);
    return jsonText({ ok: true, defaultWorkspace: dir, dshWorkspace: ensured.workspace ?? dir, dshWorkspaceCreated: ensured.created === true, dshWorkspaceError: ensured.ok ? undefined : ensured.reason });
  }

  if (name === 'list_codex_sessions') {
    const limit = Math.min(Number(args.limit ?? 15) || 15, 100);
    const sessions = readSessions('codex', { root: path.join(CODEX_HOME(), 'sessions') })
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, limit)
      .map((ir) => ({ id: ir.id, title: ir.title, cwd: ir.cwd, messages: ir.messages.length, startedAt: ir.startedAt ? new Date(ir.startedAt).toISOString() : null }));
    return jsonText({ codexHome: CODEX_HOME(), sessions });
  }

  if (name === 'export_dsh_session_to_codex') {
    const s = findDshSession(String(args.sessionId ?? ''));
    if (!s) return fail(`找不到 DSH 会话：${args.sessionId}`);
    const records = readLog(s.file).records;
    const head = records[0] ?? {};
    if (!records.some((r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user')) {
      return fail('该 DSH 会话没有真人用户消息（只有系统/运行时注入），导出后不会形成有效轮次，已取消。');
    }
    const codexHome = CODEX_HOME();
    const result = writeCodexSession(s.file, { codexHome });
    const uuid = String(head.id ?? '').replace(/^session-/, '');
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : sessionTitle(records);
    const firstUser = records.find((r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user');
    const firstText = (firstUser?.data?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join(' ').trim().slice(0, 120) || title;
    const ensured = await ensureThreadRow(codexHome, {
      id: uuid,
      rolloutPath: result.path,
      cwd: head.cwd ?? os.homedir(),
      title,
      firstUserMessage: firstText,
      createdAtMs: Number.isFinite(head.createdAt) ? head.createdAt : Date.now(),
    });
    if (!ensured.ok) return fail(`写入 Codex 线程元数据失败：${ensured.reason}`);
    const migrated = runCodexMigrate(codexHome);
    if (!migrated.ok) {
      return jsonText({ ok: false, sessionId: uuid, rolloutPath: result.path, lines: result.lines, error: migrated.error, output: migrated.output?.slice(0, 2000) });
    }
    const summary = await threadSummary(codexHome, uuid);
    return jsonText({ ok: true, codexSessionId: uuid, title, rolloutPath: result.path, lines: result.lines, migrated: true, summary });
  }

  if (name === 'import_dsh_zip_to_codex') {
    if (!args.zipPath) return fail('需要 zipPath（DSH 会话打包生成的 ZIP 路径）');
    const zipPath = path.resolve(String(args.zipPath));
    if (!fs.existsSync(zipPath)) return fail(`找不到 ZIP：${zipPath}`);
    const codexHome = CODEX_HOME();
    const sessions = readZipSessions(zipPath);
    if (!sessions.length) return fail('ZIP 里没有找到 DSH 会话日志（session.v4.jsonl.zstd / .jsonl）');
    const forcedCwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(args.cwd.trim()) : configuredWorkspace();
    if (forcedCwd) fs.mkdirSync(forcedCwd, { recursive: true });
    const imported = [];
    const skipped = [];
    const failed = [];
    for (const item of sessions) {
      const head = item.records[0];
      const uuid = String(head.id).replace(/^session-/, '');
      try {
        if (!item.records.some((r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user')) {
          skipped.push({ codexSessionId: uuid, reason: '没有真人用户消息，跳过（不会形成有效轮次）' });
          continue;
        }
        if ((await threadExists(codexHome, uuid)) && args.replace !== true) {
          skipped.push({ codexSessionId: uuid, reason: 'Codex 已有同名线程（传 replace: true 可覆盖）' });
          continue;
        }
        let cwd = forcedCwd ?? head.cwd ?? os.homedir();
        if (!fs.existsSync(cwd)) cwd = os.homedir();
        head.cwd = cwd;
        const out = writeCodexRolloutFromRecords(item.records, { codexHome });
        const title = sessionTitle(item.records);
        const first = item.records.find((r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user');
        const firstText = (first?.data?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join(' ').trim().slice(0, 120) || title;
        const ensured = await ensureThreadRow(codexHome, {
          id: uuid,
          rolloutPath: out.path,
          cwd,
          title,
          firstUserMessage: firstText,
          createdAtMs: Number.isFinite(head.createdAt) ? head.createdAt : Date.now(),
        });
        if (!ensured.ok) {
          failed.push({ codexSessionId: uuid, reason: ensured.reason });
          continue;
        }
        imported.push({ codexSessionId: uuid, title, rolloutPath: out.path, lines: out.lines });
      } catch (error) {
        failed.push({ codexSessionId: uuid, reason: error?.message ?? String(error) });
      }
    }
    let migrated = null;
    let summaries = {};
    if (imported.length) {
      migrated = runCodexMigrate(codexHome);
      if (migrated.ok) {
        summaries = Object.fromEntries(await Promise.all(imported.map(async (x) => [x.codexSessionId, await threadSummary(codexHome, x.codexSessionId)])));
      }
    }
    return jsonText({ ok: imported.length > 0 && !!migrated?.ok, zipPath, found: sessions.length, imported, skipped, failed, migrated, summaries });
  }

  if (name === 'import_codex_session_to_dsh') {
    const all = readSessions('codex', { root: path.join(CODEX_HOME(), 'sessions') }).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    let ir;
    if (args.sessionId) {
      const ref = String(args.sessionId);
      ir = all.find((x) => x.id === ref) ?? all.find((x) => x.id.startsWith(ref) || x.id.includes(ref));
    } else {
      ir = all[0];
    }
    if (!ir) return fail(`找不到 Codex 会话：${args.sessionId ?? '(没有任何 rollout)'}`);
    // 目标工作区：显式 cwd → Codex 原 cwd（已注册时）→ DSH 默认工作区
    const dshHome = DSH_HOME();
    let targetCwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(args.cwd.trim()) : configuredWorkspace();
    if (!targetCwd) {
      let registered = [];
      try {
        const ws = JSON.parse(fs.readFileSync(path.join(dshHome, 'storages', 'workspace.json'), 'utf8'));
        registered = Object.values(ws?.tables?.workspaces ?? {}).map((w) => w.path);
      } catch {
        registered = [];
      }
      targetCwd = registered.includes(ir.cwd) ? ir.cwd : defaultWorkspacePath(dshHome);
    }
    ir.cwd = targetCwd;
    const written = writeDshSession(ir, { dshHome, overwrite: args.overwrite === true });
    if (written.skipped) return jsonText({ ok: false, sessionId: written.id, path: written.path, skipped: written.skipped });
    try {
      fs.mkdirSync(targetCwd, { recursive: true });
    } catch {
      /* 工作区目录建不出来只影响归组 */
    }
    const attach = attachToWorkspace(written.id, targetCwd);
    return jsonText({ ok: true, dshSessionId: written.id, path: written.path, records: written.records, cwd: targetCwd, attach });
  }

  return fail(`未知工具：${name}`);
}

// ---------------------------------------------------------------- MCP stdio

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleLine(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;
  try {
    let result;
    if (method === 'initialize') {
      result = {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-session-pack', version: VERSION },
      };
    } else if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    } else if (method === 'ping') {
      result = {};
    } else if (method === 'tools/list') {
      result = { tools: TOOLS };
    } else if (method === 'resources/list') {
      result = { resources: [] };
    } else if (method === 'resources/templates/list') {
      result = { resourceTemplates: [] };
    } else if (method === 'prompts/list') {
      result = { prompts: [] };
    } else if (method === 'tools/call') {
      result = await callTool(params?.name, params?.arguments ?? {});
    } else {
      if (isNotification) return;
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    if (!isNotification) send({ jsonrpc: '2.0', id, result });
  } catch (error) {
    if (!isNotification) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `错误：${error?.message ?? String(error)}` }], isError: true } });
    }
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) void handleLine(line);
  }
});
process.stdin.on('end', () => {
  if (buffer.trim()) void handleLine(buffer.trim());
});

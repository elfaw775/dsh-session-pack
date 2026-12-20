/**
 * Session-pack engine: read DSH session logs, render a transcript, stage files,
 * and produce one ZIP for upload. No DSH imports so it can also be run standalone
 * (`node engine.js selftest`) to verify the pipeline without the Host.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { zipDirectoryToFile, unzipToDirectory, ZipReader } from './zip.js';
import { zstdStore } from './zstd-store.js';

export const ENGINE_VERSION = '1.0.0';

/**
 * 本机的默认工作区：优先 DSH 自己在 workspace.json 里登记的默认工作区，
 * 取不到就落到 `~/Documents/deepseek-harness/default-workspace`（与 DSH 首次启动时一致）。
 * 跨机器导入时用它承接"原工作区在本机不存在"的会话。
 * @param {string} [dshHome]
 * @returns {string} 绝对路径
 */
export function defaultWorkspacePath(dshHome) {
  const home = resolveDshHome(dshHome);
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'));
    const id = data?.global?.defaultWorkspaceId;
    const record = id ? data?.tables?.workspaces?.[id] : null;
    if (record?.path && path.isAbsolute(record.path)) return record.path;
  } catch {
    /* 没有注册表就回退到约定路径 */
  }
  return path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
}

export function resolveDshHome(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.DSH_HOME) return path.resolve(process.env.DSH_HOME);
  return path.join(os.homedir(), '.dsh');
}

/** DSH workspace registry 当前支持导入的存储版本。 */
const WORKSPACE_SNAPSHOT_VERSION = 2;

/** DSH workspace.json 的路径。 */
function workspaceStatePath(dshHome) {
  return path.join(resolveDshHome(dshHome), 'storages', 'workspace.json');
}

/**
 * 读取 DSH workspace.json；缺文件或损坏时返回错误而不抛异常，方便打包/恢复降级。
 * @param {string} [dshHome]
 * @returns {{state: object|null, error?: string}}
 */
function loadWorkspaceState(dshHome) {
  const file = workspaceStatePath(dshHome);
  if (!fs.existsSync(file)) return { state: null };
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state || typeof state !== 'object') throw new Error('根节点不是对象');
    return { state };
  } catch (error) {
    return { state: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** workspace.json 是否符合当前 DSH domain 存储形状。 */
function isWorkspaceStateShape(state) {
  return Boolean(
    state
    && typeof state === 'object'
    && state.global
    && typeof state.global === 'object'
    && state.tables
    && state.tables.workspaces
    && typeof state.tables.workspaces === 'object',
  );
}

/**
 * 生成放进打包 ZIP 的 workspace.json 快照。
 *
 * - `includeEmpty=true`（全量打包）：保留所有 workspace 记录，包括空工作区。
 * - 否则只保留包含已打包会话的 workspace。
 * - workspace 成员、归档、置顶集合都过滤到已打包的会话 ID，避免把无关会话带过去。
 * - 不复制 `pendingMutation` 这类瞬时状态。
 *
 * @param {object} state - 原始 workspace.json 内容
 * @param {Iterable<string>} sessionIds - 实际打进 ZIP 的会话 ID
 * @param {boolean} includeEmpty - 是否保留空 workspace
 * @returns {object|null}
 */
export function buildWorkspaceSnapshot(state, sessionIds, includeEmpty) {
  if (!isWorkspaceStateShape(state)) return null;
  if (state.unit && state.unit.name !== undefined && state.unit.name !== 'workspace') return null;
  if (state.unit && state.unit.version !== undefined && Number(state.unit.version) !== WORKSPACE_SNAPSHOT_VERSION) return null;
  const packed = sessionIds instanceof Set ? sessionIds : new Set(sessionIds ?? []);
  const source = state.tables.workspaces;
  const ordered = Array.isArray(state.global.workspaceIds) ? state.global.workspaceIds : Object.keys(source);
  const workspaces = {};
  const workspaceIds = [];
  for (const id of ordered) {
    const record = source[id];
    if (!record || typeof record !== 'object' || typeof record.path !== 'string') continue;
    const ids = (Array.isArray(record.sessionIds) ? record.sessionIds : []).filter((sid) => packed.has(sid));
    if (!includeEmpty && ids.length === 0) continue;
    workspaces[id] = { ...record, sessionIds: ids };
    workspaceIds.push(id);
  }
  const global = {
    ...state.global,
    workspaceIds,
    archivedSessionIds: (Array.isArray(state.global.archivedSessionIds) ? state.global.archivedSessionIds : []).filter((sid) => packed.has(sid)),
    pinnedSessionIds: (Array.isArray(state.global.pinnedSessionIds) ? state.global.pinnedSessionIds : []).filter((sid) => packed.has(sid)),
  };
  delete global.pendingMutation;
  if (global.defaultWorkspaceId && !workspaces[global.defaultWorkspaceId]) delete global.defaultWorkspaceId;
  return {
    unit: state.unit,
    global,
    tables: { workspaces },
  };
}

/** 从 POSIX 或 Windows 风格的源路径里取最后一段目录名。 */
export function sourceWorkspaceName(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  raw = raw.replace(/[\\/]+$/, '');
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return '';
  const name = parts[parts.length - 1];
  // Windows 盘符根（C:）没有最后一段目录名，给一个明确且合法的兜底名。
  return /^[A-Za-z]:$/.test(name) ? `${name[0]}-root` : name;
}

/** 把任意 workspace 名转换成当前目标根目录下可用的目录名（兼顾 Windows 规则）。 */
export function sanitizeWorkspaceDirName(value) {
  let name = String(value ?? '').normalize('NFC');
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  name = name.replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') name = '_workspace';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`;
  return name;
}

/**
 * 为 targetRoot 模式规划源路径 → 本地子目录映射。
 *
 * 默认使用源路径最后一段目录名。不同源路径产生同名（含 Windows 大小写不敏感冲突）时，
 * 给冲突的源路径追加源路径 short hash，保证映射稳定且唯一。当前会话包的所有名字都唯一，
 * 因此实际目录名就是 sidebar / test / 实践 等原目录名。
 *
 * @param {string} targetRoot - 本地目标根目录
 * @param {Iterable<string>} sourcePaths - 原始 cwd / workspace 路径
 * @returns {{targetRoot: string, paths: Map<string, string>, collisionGroups: Array<{name: string, sources: string[]}>}}
 */
export function planTargetRootPaths(targetRoot, sourcePaths) {
  const root = path.resolve(targetRoot);
  const seen = new Set();
  const entries = [];
  for (const value of sourcePaths ?? []) {
    if (typeof value !== 'string' || !value.trim() || seen.has(value)) continue;
    seen.add(value);
    const base = sanitizeWorkspaceDirName(sourceWorkspaceName(value));
    entries.push({ source: value, base });
  }
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.base.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const collisionGroups = [];
  const used = new Set();
  const paths = new Map();
  for (const entry of entries) {
    const group = groups.get(entry.base.toLowerCase());
    let name = entry.base;
    if (group.length > 1) {
      const hash = crypto.createHash('sha256').update(entry.source).digest('hex').slice(0, 8);
      name = `${entry.base}-${hash}`;
    }
    let candidate = name;
    let counter = 1;
    while (used.has(candidate.toLowerCase())) candidate = `${name}-${++counter}`;
    used.add(candidate.toLowerCase());
    const full = path.resolve(root, candidate);
    const relative = path.relative(root, full);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`目标 workspace 路径越出目标根目录：${entry.source} → ${full}`);
    }
    paths.set(entry.source, full);
    if (group.length > 1 && group[0] === entry) {
      collisionGroups.push({ name: entry.base, sources: group.map((item) => item.source) });
    }
  }
  return { targetRoot: root, paths, collisionGroups };
}

/** 读取恢复包里可选的 workspace.json 快照。 */
function readRestoreWorkspaceSnapshot(staging, warnings) {
  const file = path.join(staging, 'workspace.json');
  if (!fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isWorkspaceStateShape(state)) throw new Error('缺少 global 或 tables.workspaces');
    if (state.unit?.name !== 'workspace' || Number(state.unit?.version) !== WORKSPACE_SNAPSHOT_VERSION) {
      throw new Error(`不支持的工作区快照版本 ${state.unit?.name ?? '?'} v${state.unit?.version ?? '?'}`);
    }
    for (const [id, record] of Object.entries(state.tables.workspaces)) {
      if (!record || typeof record.path !== 'string' || !Array.isArray(record.sessionIds)) {
        throw new Error(`workspace ${id} 的记录不合法`);
      }
    }
    const workspaceIds = Array.isArray(state.global.workspaceIds) ? state.global.workspaceIds : [];
    if (!workspaceIds.length && Object.keys(state.tables.workspaces).length) {
      state.global.workspaceIds = Object.keys(state.tables.workspaces);
    }
    return state;
  } catch (error) {
    warnings.push(`workspace.json 快照已忽略：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const fmtTime = (ms) => {
  if (!ms) return '-';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * Decompress every zstd frame in a DSH session log. DSH appends one frame per
 * write batch, so a single-pass decompressor would return only the first event.
 */
export function decompressFrames(buf) {
  const MAGIC = 0xfd2fb528;
  const chunks = [];
  let p = 0;
  let frames = 0;
  while (p + 4 <= buf.length) {
    if (buf.readUInt32LE(p) !== MAGIC) break;
    const start = p;
    try {
      p += 4;
      const fhd = buf[p++];
      const fcsFlag = fhd >> 6;
      const singleSegment = (fhd >> 5) & 1;
      const checksum = (fhd >> 2) & 1;
      if (!singleSegment) p += 1;
      p += [0, 1, 2, 4][fhd & 3];
      p += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
      for (;;) {
        const bh = buf.readUIntLE(p, 3);
        p += 3;
        const last = bh & 1;
        const type = (bh >> 1) & 3;
        const size = bh >> 3;
        p += type === 1 ? 1 : size;
        if (last) break;
      }
      if (checksum) p += 4;
      if (p > buf.length) break;
    } catch {
      break; // 活会话末尾可能正在写入
    }
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(start, p)));
      frames++;
    } catch {
      break;
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), frames };
}

export function readLog(file) {
  const buf = fs.readFileSync(file);
  const { text, frames } = decompressFrames(buf);
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      /* 截断的尾行 */
    }
  }
  return { records, frames, sizeBytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

/** 比较两个模型选择是否完全一致（reasoningEffort 缺省也参与比较）。 */
function sameModelSelection(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || right === undefined) return false;
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort;
}

/** 把 request/header 里的 config 转成 model/selection 的数据形状。 */
function selectionFromRequestHeader(header) {
  const config = header?.config;
  if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string') return null;
  const selection = { provider: config.provider, model: config.model };
  if (header.adapterDefaults?.reasoningEffort !== true && typeof config.reasoningEffort === 'string') {
    selection.reasoningEffort = config.reasoningEffort;
  }
  return selection;
}

/**
 * 按 DSH modelSelection projection 的规则计算会话下一次请求会使用的模型路由。
 * `model/selection` 设置 pending；后续匹配该选择的 `request/header` 会把 pending 清空，
 * 否则 pending 继续覆盖 lastUsed。
 *
 * @param {object[]} records - 会话记录（首条通常是 header）
 * @returns {{provider: string, model: string, reasoningEffort?: string}|null}
 */
export function effectiveModelSelection(records) {
  let lastUsed = null;
  let pending = null;
  for (const record of records ?? []) {
    if (record?.type === 'model/selection') {
      const data = record.data;
      if (!data || typeof data.provider !== 'string' || typeof data.model !== 'string') continue;
      const selection = { provider: data.provider, model: data.model };
      if (typeof data.reasoningEffort === 'string') selection.reasoningEffort = data.reasoningEffort;
      if (!sameModelSelection(pending, selection)) pending = selection;
    } else if (record?.type === 'request/header') {
      const selection = selectionFromRequestHeader(record.data?.header);
      if (!selection) continue;
      if (sameModelSelection(pending, selection)) pending = null;
      lastUsed = selection;
    }
  }
  return pending ?? lastUsed;
}

/**
 * 在一个冷会话日志末尾追加 model/selection 事件（用于把导入会话适配到当前宿主可用模型）。
 * 只追加一个事件，旧事件逐行不变；第一帧仍是单行 header。
 *
 * @param {string} file - 会话日志路径（.jsonl.zstd 或 .jsonl）
 * @param {{provider: string, model: string, reasoningEffort?: string}} selection
 * @returns {{file: string, seq: number, time: number, selection: object, recordsBefore: number, recordsAfter: number, bytesBefore: number, bytesAfter: number}}
 */
export function appendModelSelection(file, selection) {
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    throw new Error('invalid model selection');
  }
  const data = { provider: selection.provider, model: selection.model };
  if (typeof selection.reasoningEffort === 'string') data.reasoningEffort = selection.reasoningEffort;
  const isZstd = file.endsWith('.zstd');
  const original = fs.readFileSync(file);
  const decoded = isZstd ? decompressFrames(original).text : original.toString('utf8');
  const rawLines = decoded.split('\n');
  const lines = rawLines.filter((line) => line.trim());
  if (!lines.length) throw new Error(`会话日志为空：${file}`);
  let maxSeq = -1;
  let maxTime = 0;
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`会话日志包含无法解析的记录：${file}`);
    }
    if (Number.isInteger(record?.seq)) maxSeq = Math.max(maxSeq, record.seq);
    if (typeof record?.time === 'number' && Number.isFinite(record.time)) maxTime = Math.max(maxTime, record.time);
  }
  const event = {
    type: 'model/selection',
    seq: maxSeq + 1,
    time: Math.max(Date.now(), maxTime + 1),
    data,
  };
  const baseText = decoded.endsWith('\n') ? decoded : `${decoded}\n`;
  const newText = `${baseText}${JSON.stringify(event)}\n`;
  const encoded = isZstd ? encodeSessionLog(newText) : Buffer.from(newText, 'utf8');
  if (isZstd) {
    const check = checkSessionLogFraming(encoded);
    if (!check.ok) throw new Error(`追加 model/selection 后日志格式不合法：${check.reason}`);
  }
  const tmp = `${file}.model-adapt-${process.pid}`;
  fs.writeFileSync(tmp, encoded);
  fs.renameSync(tmp, file);
  return {
    file,
    seq: event.seq,
    time: event.time,
    selection: data,
    recordsBefore: lines.length,
    recordsAfter: lines.length + 1,
    bytesBefore: original.length,
    bytesAfter: encoded.length,
  };
}

export function discoverSessions(dshHome) {
  const root = path.join(resolveDshHome(dshHome), 'sessions');
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const slug of fs.readdirSync(root)) {
    const dir = path.join(root, slug);
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    for (const id of fs.readdirSync(dir)) {
      const file = path.join(dir, id, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) continue;
      const fst = fs.statSync(file);
      out.push({ id, slug, dir: path.join(dir, id), file, sizeBytes: fst.size, mtimeMs: fst.mtimeMs });
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

const textOf = (rec) => {
  const content = rec?.data?.content ?? rec?.data?.message?.content ?? [];
  if (!Array.isArray(content)) return '';
  return content.filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim();
};

export function analyze(records) {
  const head = records.find((r) => r.type === 'session') || {};
  const titleRec = [...records].reverse().find((r) => r.type === 'session/title');
  const firstUser = records.find((r) => r.type === 'user/message' && r.data?.source?.kind === 'user');
  const title = titleRec?.data?.title || (firstUser ? textOf(firstUser).slice(0, 40).replace(/\s+/g, ' ') : '(无标题)');
  const models = new Set();
  for (const r of records) {
    if (r.type === 'request/header' && r.data?.header?.config?.model) {
      const c = r.data.header.config;
      models.add(c.provider ? `${c.provider}/${c.model}` : c.model);
    }
  }
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let turns = 0;
  const attachments = new Map();
  for (const r of records) {
    if (r.type === 'turn/start') turns++;
    if (r.type === 'assistant/message' && r.data?.usage) {
      const u = r.data.usage;
      tokens.input += u.inputTokens || 0;
      tokens.output += u.outputTokens || 0;
      tokens.cacheRead += u.cacheReadTokens || 0;
      tokens.cacheWrite += u.cacheWriteTokens || 0;
      tokens.total += u.totalTokens || 0;
    }
    const content = r.data?.content ?? r.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const p of content) {
      const a = p?.attachment;
      if (typeof a?.attachmentId === 'string' && a.attachmentId.startsWith('sha256:')) {
        const id = a.attachmentId.slice(7);
        attachments.set(id, { id, mediaType: a.mediaType || '', name: a.name || '', bytes: a.bytes || 0 });
      }
    }
  }
  const pick = (type, key) => records.find((r) => r.type === type)?.data?.[key] ?? null;
  return {
    title,
    cwd: head.cwd ?? null,
    createdAt: head.createdAt ?? null,
    agentPreset: head.agentPreset ?? null,
    lastActivity: records.length ? records[records.length - 1].time ?? null : null,
    models: [...models],
    turns,
    tokens,
    attachments: [...attachments.values()],
    sandboxMode: pick('sandbox/mode', 'mode'),
    approvalPolicy: pick('approval/policy', 'policy'),
    userMessages: records.filter((r) => r.type === 'user/message' && r.data?.source?.kind === 'user').length,
    assistantMessages: records.filter((r) => r.type === 'assistant/message').length,
    toolCalls: records.filter((r) => r.type === 'tool/call').length,
    records: records.length,
  };
}

const prettyJson = (s) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return String(s);
  }
};

export function renderTranscript(meta, records, opts = {}) {
  const reasoning = opts.reasoning !== false;
  const tools = opts.tools !== false;
  const maxToolChars = opts.maxToolChars ?? 2000;
  const L = [];
  L.push(`# ${meta.title}`, '');
  L.push('| 字段 | 值 |', '| --- | --- |');
  L.push(`| Session | \`${meta.id}\` |`);
  L.push(`| 工作目录 | \`${meta.cwd ?? '-'}\` |`);
  L.push(`| 创建时间 | ${fmtTime(meta.createdAt)} |`);
  L.push(`| 模型 | ${(meta.models || []).join(', ') || '-'} |`);
  L.push(`| 轮次 / 记录 | ${meta.turns} / ${meta.records} |`);
  L.push(`| 消息 | 用户 ${meta.userMessages} · 助手 ${meta.assistantMessages} · 工具 ${meta.toolCalls} |`);
  L.push(`| Token | 输入 ${meta.tokens.input} · 输出 ${meta.tokens.output} · 合计 ${meta.tokens.total} |`);
  L.push('');
  for (const rec of records) {
    if (rec.type === 'user/message') {
      const kind = rec.data?.source?.kind ?? 'user';
      const text = textOf(rec);
      if (!text) continue;
      if (kind === 'user') L.push(`## 🧑 用户 · ${fmtTime(rec.time)}`, '', text, '');
      else L.push(`<details><summary>📎 注入上下文 (${kind})</summary>`, '', text, '', '</details>', '');
      continue;
    }
    if (rec.type === 'assistant/message') {
      const content = rec.data?.message?.content ?? [];
      const texts = content.filter((p) => p.type === 'text').map((p) => p.text).join('\n\n').trim();
      const think = content.filter((p) => p.type === 'reasoning').map((p) => p.text).join('\n\n').trim();
      const calls = content.filter((p) => p.type === 'tool-call');
      const images = content.filter((p) => p.type === 'image');
      if (!texts && !calls.length && !images.length && !(reasoning && think)) continue;
      L.push(`## 🤖 助手 · ${fmtTime(rec.time)}`, '');
      if (reasoning && think) L.push('<details><summary>思考过程</summary>', '', think, '', '</details>');
      if (texts) L.push(texts, '');
      for (const img of images) {
        const a = img.attachment;
        if (a) L.push(`> 🖼 \`${a.name || a.attachmentId}\` (${a.mediaType}, ${a.bytes} B)`, '');
      }
      if (tools) {
        for (const c of calls) L.push('<details><summary>🔧 工具调用 ' + c.name + '</summary>', '', '```json', prettyJson(c.arguments), '```', '', '</details>', '');
      }
      continue;
    }
    if (rec.type === 'tool/result' && tools) {
      const text = textOf(rec);
      if (!text) continue;
      L.push('```text', text.length > maxToolChars ? text.slice(0, maxToolChars) + '\n… (截断)' : text, '```', '');
    }
  }
  return L.join('\n');
}

const EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/zip': 'zip',
};

/**
 * Build one ZIP for the given sessions.
 * @param {object} options
 * @param {string} [options.dshHome] - DSH home (defaults to $DSH_HOME)
 * @param {string[]} [options.sessionIds] - explicit session ids; empty means all
 * @param {string} [options.workspace] - slug substring filter
 * @param {string} options.outDir - where the zip lands
 * @param {boolean} [options.includeMarkdown=true]
 * @param {boolean} [options.includeLog=true] - original lossless .jsonl.zstd
 * @param {boolean} [options.includeJsonl=false] - decompressed canonical JSONL
 * @param {boolean} [options.includeMedia=true] - attachments referenced by the logs
 * @param {string} [options.name] - zip base name
 */
export function pack(options) {
  const dshHome = resolveDshHome(options.dshHome);
  const outDir = path.resolve(options.outDir ?? path.join(os.homedir(), 'Downloads', 'dsh-session-pack'));
  const includeMarkdown = options.includeMarkdown !== false;
  const includeLog = options.includeLog !== false;
  const includeJsonl = options.includeJsonl === true;
  const includeMedia = options.includeMedia !== false;
  const maxRecords = options.maxRecords ?? 0;

  let candidates = discoverSessions(dshHome);
  if (options.sessionIds?.length) {
    const wants = options.sessionIds.map((w) => String(w));
    candidates = candidates.filter((s) => wants.some((w) => s.id === w || s.id.startsWith(w) || s.id.startsWith(`session-${w}`)));
  }
  if (options.workspace) candidates = candidates.filter((s) => s.slug.includes(options.workspace));
  if (!candidates.length) throw new Error('没有匹配到任何会话');

  fs.mkdirSync(outDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pack-'));
  const mediaDir = path.join(staging, 'media');
  const mediaExt = new Map();
  let mediaCopied = 0;
  const indexEntries = [];
  let recordsTotal = 0;
  let bytesLog = 0;
  const truncated = [];

  try {
    for (const s of candidates) {
      const { records, frames, sizeBytes, sha256 } = readLog(s.file);
      if (!records.length) continue;
      const meta = analyze(records);
      const modelSelection = effectiveModelSelection(records);
      const id = s.id;
      const dir = path.join(staging, s.slug, id);
      fs.mkdirSync(dir, { recursive: true });

      if (includeMarkdown) {
        const md = renderTranscript(
          { ...meta, id },
          maxRecords && records.length > maxRecords ? records.slice(-maxRecords) : records,
          { reasoning: options.reasoning, tools: options.tools, maxToolChars: options.maxToolChars },
        );
        fs.writeFileSync(path.join(dir, 'transcript.md'), md);
        if (records.length > maxRecords && maxRecords > 0) truncated.push(id);
      }
      if (includeLog) fs.copyFileSync(s.file, path.join(dir, path.basename(s.file)));
      if (includeJsonl) {
        fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      }
      const entry = {
        id,
        workspace: s.slug,
        cwd: meta.cwd,
        title: meta.title,
        createdAt: meta.createdAt,
        lastActivity: meta.lastActivity,
        modelSelection,
        models: meta.models,
        turns: meta.turns,
        tokens: meta.tokens,
        ...{ userMessages: meta.userMessages, assistantMessages: meta.assistantMessages, toolCalls: meta.toolCalls, records: meta.records },
        frames,
        sizeBytes,
        sha256,
        attachments: meta.attachments.map((a) => a.id),
        files: {
          transcript: includeMarkdown ? `${s.slug}/${id}/transcript.md` : null,
          log: includeLog ? `${s.slug}/${id}/session.v4.jsonl.zstd` : null,
          jsonl: includeJsonl ? `${s.slug}/${id}/session.v4.jsonl` : null,
        },
      };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(entry, null, 2) + '\n');

      if (includeMedia && meta.attachments.length) {
        fs.mkdirSync(mediaDir, { recursive: true });
        for (const a of meta.attachments) {
          const ext = EXT[a.mediaType] || (a.name.includes('.') ? a.name.split('.').pop().toLowerCase() : 'bin');
          const target = path.join(mediaDir, `${a.id}.${ext}`);
          mediaExt.set(a.id, ext);
          if (fs.existsSync(target)) continue;
          const src = path.join(dshHome, 'attachments', 'v1', 'objects', a.id.slice(0, 2), a.id);
          if (!fs.existsSync(src)) continue;
          fs.copyFileSync(src, target);
          mediaCopied++;
        }
      }
      indexEntries.push(entry);
      recordsTotal += records.length;
      bytesLog += sizeBytes;
    }

    if (!indexEntries.length) throw new Error('没有匹配到任何会话');

    // workspace.json 快照：全量包保留全部 workspace（含空工作区），子集包只保留相关 workspace。
    const allScope = !options.sessionIds?.length && !options.workspace;
    const { state: workspaceState, error: workspaceStateError } = loadWorkspaceState(dshHome);
    let workspaceSnapshot = null;
    if (workspaceState) {
      workspaceSnapshot = buildWorkspaceSnapshot(workspaceState, indexEntries.map((e) => e.id), allScope);
    }
    if (workspaceSnapshot) {
      fs.writeFileSync(path.join(staging, 'workspace.json'), JSON.stringify(workspaceSnapshot, null, 2) + '\n');
    }
    const workspaceWarning = workspaceState && !workspaceSnapshot
      ? 'workspace.json 的版本或结构不受支持，未写入工作区快照'
      : workspaceStateError
        ? `workspace.json 读取失败：${workspaceStateError}`
        : null;
    const workspaceStateSummary = workspaceSnapshot
      ? {
          included: true,
          workspaces: Object.keys(workspaceSnapshot.tables.workspaces).length,
          archivedSessions: workspaceSnapshot.global.archivedSessionIds.length,
          pinnedSessions: workspaceSnapshot.global.pinnedSessionIds.length,
        }
      : { included: false, ...(workspaceWarning ? { warning: workspaceWarning } : {}) };

    const totals = indexEntries.reduce(
      (acc, e) => {
        acc.sessions++;
        acc.records += e.records;
        acc.tokens.total += e.tokens.total;
        acc.tokens.input += e.tokens.input;
        acc.tokens.output += e.tokens.output;
        acc.bytes += e.sizeBytes;
        return acc;
      },
      { sessions: 0, records: 0, tokens: { total: 0, input: 0, output: 0 }, bytes: 0 },
    );

    const summary = {
      tool: 'dsh-session-pack',
      engineVersion: ENGINE_VERSION,
      generatedAt: new Date().toISOString(),
      dshHome,
      mediaExt: Object.fromEntries(mediaExt),
      truncatedTranscripts: truncated,
      workspaceState: workspaceStateSummary,
      totals,
      sessions: indexEntries,
    };
    fs.writeFileSync(path.join(staging, 'index.json'), JSON.stringify(summary, null, 2) + '\n');
    fs.writeFileSync(path.join(staging, 'index.md'), renderIndex(summary));

    const base = options.name || `dsh-pack-${indexEntries.length === candidates.length && !options.sessionIds && !options.workspace ? 'all' : indexEntries.length + 'sessions'}-${stamp()}`;
    const zipPath = path.join(outDir, `${base}.zip`);
    const zipped = zipDirectory(staging, zipPath, options.compressionLevel);
    return {
      zipPath,
      bytes: fs.statSync(zipPath).size,
      sessions: indexEntries.length,
      records: recordsTotal,
      tokens: totals.tokens.total,
      mediaCopied,
      sourceBytes: bytesLog,
      titles: indexEntries.map((e) => e.title).slice(0, 20),
      truncated,
      workspaceSnapshot: Boolean(workspaceSnapshot),
      workspaceCount: workspaceSnapshot ? Object.keys(workspaceSnapshot.tables.workspaces).length : 0,
      warnings: workspaceWarning ? [workspaceWarning] : [],
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function renderIndex(summary) {
  const L = [];
  L.push('# DSH 会话打包索引', '');
  L.push(`- 生成时间：${summary.generatedAt}`);
  L.push(`- 来源：\`${summary.dshHome}\``);
  L.push(`- 会话 ${summary.totals.sessions} · 记录 ${summary.totals.records.toLocaleString()} · Token ${summary.totals.tokens.total.toLocaleString()}`);
  L.push(`- 原始日志 ${fmtBytes(summary.totals.bytes)}`, '');
  if (summary.workspaceState?.included) {
    L.push(`- 工作区快照：${summary.workspaceState.workspaces} 个 workspace（归档 ${summary.workspaceState.archivedSessions}，置顶 ${summary.workspaceState.pinnedSessions}）`);
  }
  L.push('');
  const byWs = {};
  for (const e of summary.sessions) (byWs[e.workspace] ??= []).push(e);
  for (const [slug, items] of Object.entries(byWs)) {
    L.push(`## 📁 ${items[0].cwd ?? slug}`, '', `\`${slug}\` · ${items.length} 个会话`, '');
    L.push('| 会话 | 最后活动 | 消息 | 记录 | Token |', '| --- | --- | --- | --- | --- |');
    for (const e of items.sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0))) {
      const link = e.files.transcript ? e.files.transcript : e.files.log;
      L.push(`| [${(e.title || '').replace(/\|/g, '\\|').slice(0, 60)}](${link}) | ${fmtTime(e.lastActivity)} | ${e.userMessages}/${e.assistantMessages} | ${e.records} | ${e.tokens.total.toLocaleString()} |`);
    }
    L.push('');
  }
  return L.join('\n');
}

function zipDirectory(staging, zipPath, compressionLevel) {
  fs.rmSync(zipPath, { force: true });
  return zipDirectoryToFile(staging, zipPath, { level: compressionLevel ?? 6 });
}

export function listZips(outDir) {
  if (!fs.existsSync(outDir)) return [];
  return fs
    .readdirSync(outDir)
    .filter((f) => f.endsWith('.zip'))
    .map((f) => {
      const st = fs.statSync(path.join(outDir, f));
      return { name: f, bytes: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

// ---------------------------------------------------------------- 路径编码（与 DSH JSONL 后端一致）
// 见 @deepseek-ai/dsh-session-persistence-jsonl 的 encodeSegment / projectKey：
// 会话日志落在 sessions/<projectKey(cwd)>/<encodeSegment(id)>/session.v<N>.jsonl.zstd

export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

export function sessionLogPath(dshHome, cwd, id, version) {
  const root = path.join(resolveDshHome(dshHome), 'sessions');
  const dir = cwd === undefined || cwd === null ? path.join(root, '_no-cwd') : path.join(root, projectKey(cwd));
  const name = version === 4 ? 'session.v4.jsonl.zstd' : `session.v${version}.jsonl.zstd`;
  return { dir: path.join(dir, encodeSegment(id)), file: path.join(dir, encodeSegment(id), name) };
}

// ---------------------------------------------------------------- 还原
/**
 * 从 ZIP 还原会话日志（及附件）到 DSH 数据目录。
 * @param {object} options
 * @param {string} options.zipPath
 * @param {string} [options.dshHome]
 * @param {boolean} [options.overwrite=false]
 * @param {boolean} [options.createWorkspaceDirs=true] - 创建失败只记警告，不中断导入
 * @param {string} [options.targetCwd] - 把会话改挂到本机这个工作区（跨机器导入用）
 * @param {string} [options.targetRoot] - 目标根目录；按每个会话原 cwd 的最后一段目录名在其下拆分 workspace
 * @param {string} [options.fallbackCwd] - 原工作区在本机不存在时的兜底工作区（不传则不改挂）
 * @param {boolean} [options.dryRun=false]
 */
export async function restore(options) {
  const zipPath = path.resolve(options.zipPath);
  if (!fs.existsSync(zipPath)) throw new Error(`找不到文件或目录：${zipPath}`);
  // 目录 = 已经解压好的包，直接就地读取；文件 = ZIP，需要解到临时目录
  const isDirectory = fs.statSync(zipPath).isDirectory();
  const dshHome = resolveDshHome(options.dshHome);
  const overwrite = options.overwrite === true;
  const createDirs = options.createWorkspaceDirs !== false;
  const dryRun = options.dryRun === true;
  const targetCwd = typeof options.targetCwd === 'string' && options.targetCwd.trim() ? path.resolve(options.targetCwd.trim()) : null;
  const targetRoot = typeof options.targetRoot === 'string' && options.targetRoot.trim() ? path.resolve(options.targetRoot.trim()) : null;
  if (targetCwd && targetRoot) throw new Error('targetCwd 与 targetRoot 不能同时指定');
  const fallbackCwd = typeof options.fallbackCwd === 'string' && options.fallbackCwd.trim() ? path.resolve(options.fallbackCwd.trim()) : null;
  const staging = isDirectory ? zipPath : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restore-'));
  const result = {
    zipPath,
    source: isDirectory ? 'directory' : 'zip',
    dshHome,
    restored: [],
    skipped: [],
    failed: [],
    attachments: { copied: 0, skipped: 0, mismatched: 0 },
    workspaces: [],
    warnings: [],
    targetCwd,
    targetRoot,
    workspaceState: null,
    workspacePathMap: {},
    remapped: 0,
    dryRun,
  };

  try {
    if (!isDirectory) await unzipTo(zipPath, staging);

    let entries = [];
    const indexPath = path.join(staging, 'index.json');
    if (fs.existsSync(indexPath)) {
      try {
        const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        if (Array.isArray(idx.sessions)) entries = idx.sessions.map((e) => ({ id: e.id, cwd: e.cwd ?? null, files: e.files ?? {} }));
      } catch {
        result.warnings.push('index.json 无法解析，改为扫描压缩包内的会话日志');
      }
    }

    if (!entries.length) {
      entries = scanZipEntries(staging).map((f) => {
        const header = tryReadHeader(path.join(staging, f));
        return { id: header?.id ?? path.basename(path.dirname(f)), cwd: header?.cwd ?? null, files: { log: f }, _path: f };
      });
    }

    result.workspaceState = readRestoreWorkspaceSnapshot(staging, result.warnings);

    // targetRoot 模式需要先把本包里所有原始 cwd / workspace 路径统一规划成唯一的目标目录，
    // 这样后续 host 端合并 workspace.json 时和 session header 的 cwd 完全一致。
    if (targetRoot) {
      const sourcePaths = new Set();
      if (result.workspaceState) {
        for (const record of Object.values(result.workspaceState.tables.workspaces)) {
          if (typeof record.path === 'string' && record.path.trim()) sourcePaths.add(record.path);
        }
      }
      for (const entry of entries) {
        const logRel = entry.files?.log ?? entry._path ?? null;
        const jsonlRel = entry.files?.jsonl ?? null;
        let logAbs = logRel ? path.join(staging, logRel) : null;
        if (!logAbs || !fs.existsSync(logAbs)) logAbs = jsonlRel ? path.join(staging, jsonlRel) : null;
        const header = logAbs && fs.existsSync(logAbs) ? tryReadHeader(logAbs) : null;
        const originalCwd = header?.cwd ?? (typeof entry.cwd === 'string' ? entry.cwd : null);
        if (typeof originalCwd === 'string' && originalCwd.trim()) sourcePaths.add(originalCwd);
      }
      const plan = planTargetRootPaths(targetRoot, sourcePaths);
      result.workspacePathMap = Object.fromEntries(plan.paths);
      for (const group of plan.collisionGroups) {
        result.warnings.push(`原 workspace 名冲突：${group.name}（${group.sources.length} 个）已用哈希后缀区分`);
      }
    }

    for (const entry of entries) {
      const logRel = entry.files?.log ?? entry._path ?? null;
      const jsonlRel = entry.files?.jsonl ?? null;
      let logAbs = logRel ? path.join(staging, logRel) : null;
      if (!logAbs || !fs.existsSync(logAbs)) logAbs = jsonlRel ? path.join(staging, jsonlRel) : null;
      if (!logAbs || !fs.existsSync(logAbs)) {
        result.failed.push({ id: entry.id, reason: '压缩包内缺少会话日志' });
        continue;
      }

      let buf = fs.readFileSync(logAbs);
      const isZstd = logAbs.endsWith('.zstd');
      const text = isZstd ? decompressFrames(buf).text : buf.toString('utf8');
      // 只切首行，避免为整份日志建一个巨大的行数组
      const nl = text.indexOf('\n');
      const headerLine = (nl < 0 ? text : text.slice(0, nl)).trim();
      let header;
      try {
        header = JSON.parse(headerLine);
      } catch {
        result.failed.push({ id: entry.id, reason: '日志首行不是合法的会话头' });
        continue;
      }
      if (header.type !== 'session' || typeof header.id !== 'string') {
        result.failed.push({ id: entry.id, reason: '日志首行缺少 session 头' });
        continue;
      }
      const id = header.id;
      const originalCwd = header.cwd ?? entry.cwd ?? null;
      let cwd = originalCwd;
      let payloadText = text;

      // 改挂目标：
      // - targetCwd：所有会话改挂到同一个本地工作区（旧模式）
      // - targetRoot：按原 cwd 最后一段目录名，在目标根目录下创建/复用对应 workspace
      // - 都没有：原工作区在本机不存在时才使用兜底工作区
      let remapTo = targetCwd;
      if (!remapTo && targetRoot && originalCwd) {
        remapTo = result.workspacePathMap[originalCwd] ?? null;
        if (!remapTo) {
          result.failed.push({ id, reason: `无法为原工作区计算目标路径：${originalCwd}` });
          continue;
        }
      }
      if (!remapTo && !targetRoot && fallbackCwd && originalCwd && !fs.existsSync(originalCwd)) remapTo = fallbackCwd;
      if (remapTo && originalCwd !== remapTo) {
        const rewritten = JSON.stringify({ ...header, cwd: remapTo });
        payloadText = nl < 0 ? rewritten : rewritten + text.slice(nl);
        cwd = remapTo;
        result.remapped++;
        if (!targetCwd && !targetRoot) {
          result.warnings.push(`原工作区在本机不存在，已挂到默认工作区：${originalCwd} → ${remapTo}`);
        }
      }

      const version = typeof header.version === 'number' ? header.version : 4;
      const target = sessionLogPath(dshHome, cwd, id, version);

      // 原始日志只在"输入不是 zstd"或"头字段被改写"时重新压缩
      if (!isZstd || payloadText !== text) {
        const zstd = encodeSessionLog(payloadText);
        if (!zstd) {
          result.failed.push({ id, reason: '当前运行环境不支持 zstd 压缩，无法写入/改写会话日志' });
          continue;
        }
        buf = zstd;
      }

      // 同一个 id 可能落在别的 slug 目录下（例如上次用了不同的 targetCwd），
      // 只比对目标路径会产生重复会话，因此按 id 跨工作区检测。
      const copies = findSessionCopies(dshHome, id, version);
      const exists = copies.includes(target.file);
      const preexisting = copies.length > 0;
      let previousCwd = null;
      if (preexisting) previousCwd = tryReadHeader(copies[0])?.cwd ?? null;
      const cwdChanged = preexisting && previousCwd !== cwd;
      if (preexisting && !overwrite) {
        result.skipped.push({ id, reason: '已存在（加 overwrite 可覆盖或迁移）', path: copies[0] });
        continue;
      }
      if (!dryRun) {
        try {
          fs.mkdirSync(target.dir, { recursive: true });
        } catch (error) {
          result.failed.push({ id, reason: `无法创建会话目录（${error.code ?? error.message}）：${target.dir}` });
          continue;
        }
        fs.writeFileSync(target.file, buf);
      }
      // 工作区目录只用于归组：建不出来不该让导入失败（新机器上原路径常常不可创建）
      if (cwd && !fs.existsSync(cwd)) {
        if (createDirs && !dryRun) {
          try {
            fs.mkdirSync(cwd, { recursive: true });
            result.warnings.push(`工作区目录不存在，已创建：${cwd}`);
          } catch (error) {
            result.warnings.push(
              `工作区目录不存在且无法创建（${error.code ?? error.message}），该会话将不归组：${cwd}。可用 targetCwd 指定本机工作区后重试。`,
            );
          }
        } else {
          result.warnings.push(`工作区目录不存在：${cwd}`);
        }
      }
      let recordCount = 0;
      for (let i = 0, ln = 0; i <= text.length; i++) {
        if (i === text.length || text.charCodeAt(i) === 10) {
          if (i > ln) recordCount++;
          ln = i + 1;
        }
      }
      // overwrite 且换到了新位置：删掉旧副本，避免同一 id 出现两份
      let copiesRemoved = 0;
      if (overwrite && !dryRun) {
        for (const other of copies) {
          if (other === target.file) continue;
          try {
            fs.rmSync(other, { force: true });
            copiesRemoved++;
            const dir = path.dirname(other);
            if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          } catch (error) {
            result.warnings.push(`旧副本删除失败（${error.code ?? error.message}）：${other}`);
          }
        }
      }

      result.restored.push({
        id,
        cwd,
        originalCwd,
        remapped: originalCwd !== cwd,
        path: target.file,
        replaced: exists,
        preexisting,
        previousCwd,
        cwdChanged,
        records: recordCount,
        copiesRemoved,
      });
      if (cwd && !result.workspaces.includes(cwd)) result.workspaces.push(cwd);
    }

    const mediaDir = path.join(staging, 'media');
    if (fs.existsSync(mediaDir) && fs.statSync(mediaDir).isDirectory()) {
      for (const name of fs.readdirSync(mediaDir)) {
        const hash = name.replace(/\.[^.]+$/, '');
        if (!/^[a-f0-9]{64}$/i.test(hash)) {
          result.attachments.skipped++;
          continue;
        }
        const body = fs.readFileSync(path.join(mediaDir, name));
        const digest = crypto.createHash('sha256').update(body).digest('hex');
        if (digest !== hash.toLowerCase()) {
          result.attachments.mismatched++;
          continue;
        }
        const dstDir = path.join(dshHome, 'attachments', 'v1', 'objects', hash.slice(0, 2));
        const dst = path.join(dstDir, hash);
        if (fs.existsSync(dst)) {
          result.attachments.skipped++;
          continue;
        }
        if (!dryRun) {
          fs.mkdirSync(dstDir, { recursive: true });
          fs.writeFileSync(dst, body);
        }
        result.attachments.copied++;
      }
    }

    if (result.restored.length && !dryRun) {
      result.note = result.workspaceState
        ? '会话日志已写入；workspace.json 快照将由 DSH 插件的 Host 代码合并到当前工作区状态。'
        : '会话日志已写入；若侧边栏仍显示「未分组」，用 /pack attach-all <工作区路径> 批量挂载（或在 DSH 插件中重试自动挂载）';
    }
    return result;
  } finally {
    if (!isDirectory) fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * 列出某个会话 id 在 sessions 根下所有工作区里的日志路径。
 * @param {string} dshHome - DSH 数据目录
 * @param {string} id - 会话 id
 * @param {number} version - 会话格式版本
 * @returns {string[]} 现有的日志文件路径
 */
function findSessionCopies(dshHome, id, version) {
  const root = path.join(resolveDshHome(dshHome), 'sessions');
  const dirName = encodeSegment(id);
  const fileName = version === 4 ? 'session.v4.jsonl.zstd' : `session.v${version}.jsonl.zstd`;
  const found = [];
  if (!fs.existsSync(root)) return found;
  for (const slug of fs.readdirSync(root)) {
    const candidate = path.join(root, slug, dirName, fileName);
    if (fs.existsSync(candidate)) found.push(candidate);
  }
  return found;
}

async function unzipTo(zipPath, staging) {
  return unzipToDirectory(zipPath, staging);
}

function scanZipEntries(staging) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/session\.v\d+\.jsonl(\.zstd)?$/.test(name)) out.push(path.relative(staging, p));
    }
  };
  walk(staging);
  return out;
}

function tryReadHeader(file) {
  try {
    const fd = fs.openSync(file, 'r');
    let buf;
    try {
      const size = fs.fstatSync(fd).size;
      buf = Buffer.alloc(Math.min(size, 512 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    let text;
    if (file.endsWith('.zstd')) {
      // header 固定在第一帧。先按第一帧长度截取，避免把几百 MB 的日志全部解压出来。
      text = decompressFrames(buf.subarray(0, frameLength(buf))).text;
    } else {
      text = buf.toString('utf8');
    }
    const line = text.split('\n').find((l) => l.trim());
    const head = JSON.parse(line);
    return head.type === 'session' ? head : null;
  } catch {
    // 首帧比 512 KiB 还大等极少见情况：退回完整读取。
    try {
      const buf = fs.readFileSync(file);
      const text = file.endsWith('.zstd') ? decompressFrames(buf).text : buf.toString('utf8');
      const line = text.split('\n').find((l) => l.trim());
      const head = JSON.parse(line);
      return head.type === 'session' ? head : null;
    } catch {
      return null;
    }
  }
}

/**
 * 把文本编码成 zstd 帧。优先用 Node 自带的 zstd 压缩；运行环境没有该能力时
 * （例如部分 Electron/旧 Node）退回零依赖的 Raw block 编码——格式合法、只是不压缩。
 * @param {string} text - 会话日志文本（JSONL）
 * @returns {Buffer} 合法的单帧 zstd 数据
 */
/** 单个压缩帧：优先 Node 自带 zstd，缺失时用零依赖 Raw block 编码。 */
function compressFrame(buffer) {
  if (typeof zlib.zstdCompressSync === 'function') {
    try {
      return zlib.zstdCompressSync(buffer);
    } catch {
      /* 落到 Raw block 编码 */
    }
  }
  return zstdStore(buffer);
}

/** 事件帧的目标大小：过小则帧数暴涨，过大则单帧解码占用变高。 */
const EVENT_FRAME_BYTES = 64 * 1024;

/**
 * 把 JSONL 文本编码成 DSH 认可的**多帧** zstd 日志。
 *
 * DSH 的读取器要求第一帧「解压后正好是一行 header + 一个换行」
 * （见 dsh-session-persistence-jsonl 的 assertZstdHeaderFrame），
 * 其余事件按批成帧。整份日志压成一帧会被判定为损坏，因此必须分帧。
 *
 * @param {string} text - 会话日志文本（首行为 header）
 * @returns {Buffer} 多帧 zstd 数据
 */
export function encodeSessionLog(text) {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) throw new Error('会话日志为空');

  const frames = [compressFrame(Buffer.from(lines[0] + '\n', 'utf8'))];
  let batch = [];
  let size = 0;
  const flush = () => {
    if (!batch.length) return;
    frames.push(compressFrame(Buffer.from(batch.join('\n') + '\n', 'utf8')));
    batch = [];
    size = 0;
  };
  for (let i = 1; i < lines.length; i++) {
    batch.push(lines[i]);
    size += lines[i].length + 1;
    if (size >= EVENT_FRAME_BYTES) flush();
  }
  flush();
  return Buffer.concat(frames);
}

/**
 * 校验一份日志的"第一帧"是否符合 DSH 要求（仅一行 header）。
 * @param {Buffer} bytes - 完整的 .jsonl.zstd 内容
 * @returns {{ ok: boolean, reason?: string, header?: object }}
 */
export function checkSessionLogFraming(bytes) {
  const { text, frames } = decompressFrames(bytes);
  if (frames === 0) return { ok: false, reason: '没有可解码的 zstd 帧' };
  // 只取第一帧的明文
  const first = decompressFrames(bytes.subarray(0, frameLength(bytes))).text;
  if (first.length === 0) return { ok: false, reason: '第一帧为空' };
  if (first.indexOf('\n') !== first.length - 1) {
    return { ok: false, reason: `第一帧不是单行 header（含 ${first.split('\n').length - 1} 个换行）` };
  }
  let header;
  try {
    header = JSON.parse(first);
  } catch {
    return { ok: false, reason: '第一帧不是合法 JSON' };
  }
  return { ok: true, header, frames, records: text.split('\n').filter(Boolean).length };
}

/** 读取第一个 zstd 帧的结束偏移。 */
function frameLength(buf) {
  const MAGIC = 0xfd2fb528;
  if (buf.length < 4 || buf.readUInt32LE(0) !== MAGIC) throw new Error('不是 zstd 帧');
  let p = 4;
  const fhd = buf[p++];
  const fcsFlag = fhd >> 6;
  const singleSegment = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  if (!singleSegment) p += 1;
  p += [0, 1, 2, 4][fhd & 3];
  p += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
  for (;;) {
    const bh = buf.readUIntLE(p, 3);
    p += 3;
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >> 3;
    p += type === 1 ? 1 : size;
    if (last) break;
  }
  if (checksum) p += 4;
  return p;
}

/**
 * 扫描并修复"第一帧不是单行 header"的会话日志（历史版本重压缩留下的损坏文件）。
 * 修复方式是：解出全部文本 → 按 DSH 规则重新分帧 → 原子替换。
 *
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {boolean} [options.dryRun]
 * @returns {{scanned: number, broken: object[], repaired: object[], failed: object[], dryRun: boolean}}
 */
export function repairSessionLogs(options = {}) {
  const dshHome = resolveDshHome(options.dshHome);
  const dryRun = options.dryRun === true;
  const report = { scanned: 0, broken: [], repaired: [], failed: [], dryRun };

  for (const entry of discoverSessions(dshHome)) {
    report.scanned++;
    let bytes;
    try {
      bytes = fs.readFileSync(entry.file);
    } catch (error) {
      report.failed.push({ id: entry.id, reason: `读取失败：${error.message}` });
      continue;
    }
    let check;
    try {
      check = checkSessionLogFraming(bytes);
    } catch (error) {
      report.failed.push({ id: entry.id, reason: `无法解析：${error.message}` });
      continue;
    }
    if (check.ok) continue;

    report.broken.push({ id: entry.id, file: entry.file, reason: check.reason });
    if (dryRun) continue;

    try {
      const { text } = decompressFrames(bytes);
      const rebuilt = encodeSessionLog(text);
      const verified = checkSessionLogFraming(rebuilt);
      if (!verified.ok) throw new Error(`重建后仍不合规：${verified.reason}`);
      const tmp = `${entry.file}.repair-${process.pid}`;
      fs.writeFileSync(tmp, rebuilt);
      fs.renameSync(tmp, entry.file);
      report.repaired.push({ id: entry.id, file: entry.file, records: verified.records, frames: verified.frames });
    } catch (error) {
      report.failed.push({ id: entry.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

export async function listRestorable(zipPath) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restore-peek-'));
  try {
    await unzipTo(path.resolve(zipPath), staging);
    const idxPath = path.join(staging, 'index.json');
    if (fs.existsSync(idxPath)) {
      const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return {
        source: 'index.json',
        generatedAt: idx.generatedAt,
        totals: idx.totals,
        sessions: (idx.sessions ?? []).map((e) => ({ id: e.id, cwd: e.cwd, title: e.title, records: e.records })),
      };
    }
    const files = scanZipEntries(staging);
    return { source: 'scan', sessions: files.map((f) => ({ file: f, id: tryReadHeader(path.join(staging, f))?.id ?? null })) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- CLI（自检 / 手工操作）

function parseCli(argv) {
  const valueFlags = new Set(['--out', '--dsh-home', '--workspace', '--target-root', '--target-cwd']);
  const flags = new Set();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valueFlags.has(a)) {
      flags.add(`${a}=${argv[++i]}`);
    } else if (a.startsWith('--')) {
      flags.add(a);
    } else {
      positional.push(a);
    }
  }
  const get = (name) => {
    const hit = [...flags].find((f) => f.startsWith(`${name}=`));
    return hit ? hit.slice(name.length + 1) : undefined;
  };
  return { flags, positional, get };
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain && process.argv[2]) {
  const cli = parseCli(process.argv.slice(3));
  const cmd = process.argv[2];
  const outDir = cli.get('--out') ?? path.join(os.tmpdir(), 'dsh-pack-selftest');
  if (cmd === 'selftest') {
    const r = pack({
      sessionIds: cli.positional.length ? cli.positional : undefined,
      workspace: cli.get('--workspace'),
      outDir,
      includeJsonl: cli.flags.has('--jsonl'),
    });
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === 'restore') {
    const r = await restore({
      zipPath: cli.positional[0],
      dshHome: cli.get('--dsh-home'),
      overwrite: cli.flags.has('--overwrite'),
      dryRun: cli.flags.has('--dry-run'),
      targetCwd: cli.get('--target-cwd'),
      targetRoot: cli.get('--target-root'),
    });
    const { workspaceState, ...summary } = r;
    console.log(JSON.stringify({ ...summary, workspaceSnapshot: Boolean(workspaceState) }, null, 2));
  } else if (cmd === 'peek') {
    console.log(JSON.stringify(await listRestorable(cli.positional[0]), null, 2));
  }
}

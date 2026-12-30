/**
 * 读取其它 agent 工具的会话，统一成中间表示（IR），供 `to-dsh` 转成 DSH 会话。
 *
 * IR:
 *   { source, id, cwd, startedAt, title?, messages: [{ role: 'user'|'assistant', text, thinking?, ts }] }
 *
 * 设计取舍：只搬运「用户/助手可见文本 + 思考过程」，跳过各家的工具调用与内部事件——
 * 那些字段各家语义不同，硬映射只会在对方工具里渲染成垃圾。工具调用在 transcript.md 里仍可见
 * （来自原始日志），但不会写进 DSH 的事件流。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readChatgptSessions } from './chatgpt.js';

/** ESM 里访问 CJS 内置模块（node:sqlite 只在较新 Node 上存在）。 */
const requireBuiltin = createRequire(import.meta.url);

// ---------------------------------------------------------------- 工具

/** 把各家 message.content（字符串或块数组）压平成 { text, thinking }。 */
/** 各家工具调用块的类型名。 */
const TOOL_CALL_TYPES = new Set(['toolCall', 'tool_call', 'tool_use', 'tool-call']);
/** 各家工具结果块的类型名。 */
const TOOL_RESULT_TYPES = new Set(['tool_result', 'toolResult', 'tool-result']);

/**
 * 解析 message.content：字符串或块数组 → { text, thinking, toolCalls, toolResults }。
 * 工具调用的 arguments 统一序列化成 JSON 字符串（DSH 的 tool-call 块就是这么存的）。
 */
export function flattenContent(content) {
  if (typeof content === 'string') return { text: content, thinking: '', toolCalls: [], toolResults: [] };
  if (!Array.isArray(content)) return { text: '', thinking: '', toolCalls: [], toolResults: [] };
  let text = '';
  let thinking = '';
  const toolCalls = [];
  const toolResults = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const type = block.type;
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      text += (block.text ?? '') + '\n';
    } else if (type === 'thinking' || type === 'reasoning') {
      thinking += (block.thinking ?? block.text ?? '') + '\n';
    } else if (TOOL_CALL_TYPES.has(type)) {
      const args = block.arguments ?? block.input ?? {};
      toolCalls.push({
        id: block.id ?? block.toolUseId ?? cryptoRandomId(),
        name: block.name ?? block.toolName ?? 'tool',
        arguments: typeof args === 'string' ? args : JSON.stringify(args),
      });
    } else if (TOOL_RESULT_TYPES.has(type)) {
      const body = typeof block.content === 'string' ? block.content : flattenContent(block.content).text;
      toolResults.push({ callId: block.tool_use_id ?? block.toolCallId ?? block.id ?? null, text: body, isError: block.is_error === true || block.isError === true });
    }
  }
  return { text: text.trim(), thinking: thinking.trim(), toolCalls, toolResults };
}

/** 生成一个稳定的伪 id（没有 crypto 依赖）。 */
function cryptoRandomId() {
  return `call_${Math.random().toString(36).slice(2, 12)}`;
}

function toMs(value) {
  if (typeof value === 'number') return value < 1e12 ? Math.round(value * 1000) : value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? Math.round(numeric * 1000) : numeric;
  }
  return Date.now();
}

// ---------------------------------------------------------------- OpenClaw（SQLite）

/**
 * 找出 OpenClaw 的 agent 数据库。
 * @param {string} [root] - 默认 ~/.openclaw
 * @returns {string[]}
 */
export function discoverOpenClawDbs(root = path.join(os.homedir(), '.openclaw')) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (item.name === 'cache' || item.name === 'runtime' || item.name === 'node_modules') continue;
        walk(abs, depth + 1);
      } else if (item.name === 'openclaw-agent.sqlite') {
        found.push(abs);
      }
    }
  };
  walk(root, 0);
  return found;
}

/** 用 node:sqlite 读取（Node ≥22.5）；不可用时退回 sqlite3 CLI。 */
function withDatabase(dbPath, run) {
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = requireBuiltin('node:sqlite'));
  } catch {
    DatabaseSync = null;
  }
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return run({
        all: (sql, params = []) => db.prepare(sql).all(...params),
      });
    } finally {
      db.close();
    }
  }
  return run({
    all: (sql, params = []) => {
      const filled = sql.replace(/\?/g, () => {
        const value = params.shift();
        return typeof value === 'number' ? String(value) : `'${String(value).replace(/'/g, "''")}'`;
      });
      const result = spawnSync('sqlite3', ['-json', dbPath, filled], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`sqlite3 读取失败：${result.stderr?.slice(0, 200)}`);
      const text = (result.stdout ?? '').trim();
      return text ? JSON.parse(text) : [];
    },
  });
}

/**
 * 列出一个 OpenClaw 数据库里的会话（含消息）。
 * @param {string} dbPath
 * @returns {object[]} IR 会话
 */
export function readOpenClawDb(dbPath) {
  return withDatabase(dbPath, (db) => {
    const sessions = db.all(
      `select s.session_id as id, s.created_at as createdAt, s.updated_at as updatedAt
         from session_windows s
        where exists (select 1 from transcript_events e where e.session_id = s.session_id)
        order by s.updated_at desc`,
    );
    const out = [];
    for (const row of sessions) {
      const events = db.all('select seq, event_json as json from transcript_events where session_id = ? order by seq asc', [row.id]);
      const ir = { source: 'openclaw', dbPath, id: row.id, cwd: null, startedAt: null, title: null, messages: [] };
      for (const ev of events) {
        let rec;
        try {
          rec = JSON.parse(ev.json);
        } catch {
          continue;
        }
        if (rec.type === 'session') {
          ir.cwd = rec.cwd ?? null;
          ir.startedAt = toMs(rec.timestamp ?? row.createdAt);
          continue;
        }
        if (rec.type === 'message' && rec.message) {
          const role = rec.message.role;
          const { text, thinking, toolCalls, toolResults } = flattenContent(rec.message.content);
          const ts = toMs(rec.timestamp ?? rec.message.timestamp);
          if (role === 'user' && text) ir.messages.push({ role: 'user', text, thinking: '', ts });
          else if (role === 'assistant' && (text || thinking || toolCalls.length)) {
            ir.messages.push({ role: 'assistant', text, thinking, toolCalls, ts });
          } else if (role === 'toolResult') {
            const body = text || flattenContent(rec.message.content).text;
            ir.messages.push({
              role: 'tool',
              callId: rec.message.toolCallId ?? rec.message.toolName ?? null,
              text: body,
              isError: rec.message.isError === true,
              ts,
            });
          }
          for (const result of toolResults) {
            ir.messages.push({ role: 'tool', callId: result.callId, text: result.text, isError: result.isError, ts });
          }
          continue;
        }
        if (rec.type === 'custom_message' && rec.content) {
          const { text } = flattenContent(rec.content);
          if (text) ir.messages.push({ role: 'assistant', text, thinking: '', ts: toMs(rec.timestamp) });
        }
      }
      if (!ir.startedAt) ir.startedAt = toMs(row.createdAt);
      const firstUser = ir.messages.find((m) => m.role === 'user');
      ir.title = firstUser ? firstUser.text.slice(0, 40).replace(/\s+/g, ' ') : '(无标题)';
      out.push(ir);
    }
    return out;
  });
}

// ---------------------------------------------------------------- Pi（明文 JSONL）

/**
 * 读取 Pi 的会话目录。
 * @param {string} [root] - 默认 ~/.pi/agent/sessions
 * @returns {object[]} IR 会话
 */
export function readPiSessions(root = path.join(os.homedir(), '.pi', 'agent', 'sessions')) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) walk(abs, depth + 1);
      else if (item.name.endsWith('.jsonl')) files.push(abs);
    }
  };
  walk(root, 0);

  return files.map((file) => {
    const ir = { source: 'pi', file, id: path.basename(file).replace(/\.jsonl$/, ''), cwd: null, startedAt: null, title: null, messages: [] };
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === 'session') {
        ir.id = rec.id ?? ir.id;
        ir.cwd = rec.cwd ?? null;
        ir.startedAt = toMs(rec.timestamp);
        continue;
      }
      if (rec.type === 'message' && rec.message) {
        const role = rec.message.role;
        const { text: body, thinking, toolCalls, toolResults } = flattenContent(rec.message.content);
        const ts = toMs(rec.timestamp ?? rec.message.timestamp);
        if (role === 'user' && body) ir.messages.push({ role: 'user', text: body, thinking: '', ts });
        else if (role === 'assistant' && (body || thinking || toolCalls.length)) ir.messages.push({ role: 'assistant', text: body, thinking, toolCalls, ts });
        else if (role === 'toolResult') ir.messages.push({ role: 'tool', callId: rec.message.toolCallId ?? null, text: body, isError: rec.message.isError === true, ts });
        for (const r2 of toolResults) ir.messages.push({ role: 'tool', callId: r2.callId, text: r2.text, isError: r2.isError, ts });
      }
    }
    if (!ir.startedAt) ir.startedAt = Date.now();
    const firstUser = ir.messages.find((m) => m.role === 'user');
    ir.title = firstUser ? firstUser.text.slice(0, 40).replace(/\s+/g, ' ') : '(无标题)';
    return ir;
  }).filter((ir) => ir.messages.length > 0);
}

// ---------------------------------------------------------------- Claude Code（明文 JSONL）

/**
 * 读取 Claude Code 的会话目录（也适用于 OpenClaw 的 cc-config/projects）。
 * @param {string} [root] - 默认 ~/.claude/projects
 * @returns {object[]} IR 会话
 */
export function readClaudeCodeSessions(root = path.join(os.homedir(), '.claude', 'projects')) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) walk(abs, depth + 1);
      else if (item.name.endsWith('.jsonl')) files.push(abs);
    }
  };
  walk(root, 0);

  const out = [];
  for (const file of files) {
    const ir = { source: 'claude-code', file, id: path.basename(file).replace(/\.jsonl$/, ''), cwd: null, startedAt: null, title: null, messages: [] };
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.sessionId) ir.id = rec.sessionId;
      if (rec.cwd) ir.cwd = rec.cwd;
      if (!ir.startedAt && rec.timestamp) ir.startedAt = toMs(rec.timestamp);
      if (rec.type !== 'user' && rec.type !== 'assistant') continue;
      const message = rec.message ?? {};
      const { text, thinking, toolCalls, toolResults } = flattenContent(message.content);
      const ts = toMs(rec.timestamp);
      // 只有工具结果的 user 记录不算真正的用户发言
      if (rec.type === 'user' && text) ir.messages.push({ role: 'user', text, thinking: '', ts });
      else if (rec.type === 'assistant' && (text || thinking || toolCalls.length)) ir.messages.push({ role: 'assistant', text, thinking, toolCalls, ts });
      for (const r2 of toolResults) ir.messages.push({ role: 'tool', callId: r2.callId, text: r2.text, isError: r2.isError, ts });
    }
    if (!ir.messages.length) continue;
    if (!ir.startedAt) ir.startedAt = Date.now();
    const firstUser = ir.messages.find((m) => m.role === 'user');
    ir.title = firstUser ? firstUser.text.slice(0, 40).replace(/\s+/g, ' ') : '(无标题)';
    out.push(ir);
  }
  return out;
}

// ---------------------------------------------------------------- Codex（rollout JSONL）

/**
 * 读取 Codex CLI 的 rollout 会话：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
 * 记录形态：
 *   { type: 'session_meta', payload: { id, timestamp, cwd, ... } }
 *   { type: 'response_item', payload: { type: 'message', role, content:[{type:'input_text'|'output_text', text}] } }
 *   { type: 'response_item', payload: { type: 'reasoning', summary:[{type:'summary_text', text}] } }
 *   { type: 'response_item', payload: { type: 'function_call', name, arguments, call_id } }
 *   { type: 'response_item', payload: { type: 'function_call_output', call_id, output } }
 *   { type: 'turn_context', payload: { cwd, model, ... } }
 * `event_msg` 里的 user_message/agent_message 与 response_item 重复，默认忽略（没有 response_item 时才回退使用）。
 * @param {string} [root] - 默认 ~/.codex/sessions
 */
export function readCodexSessions(root = path.join(os.homedir(), '.codex', 'sessions')) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) walk(abs, depth + 1);
      else if (item.name.endsWith('.jsonl')) files.push(abs);
    }
  };
  walk(root, 0);

  const out = [];
  for (const file of files) {
    const ir = { source: 'codex', file, id: path.basename(file, '.jsonl'), cwd: null, startedAt: null, title: null, messages: [] };
    const eventMessages = [];
    let uuid = null;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = rec.payload ?? {};
      const ts = toMs(rec.timestamp ?? payload.timestamp);
      if (rec.type === 'session_meta') {
        uuid = payload.id ?? uuid;
        ir.cwd = payload.cwd ?? ir.cwd;
        ir.startedAt = toMs(payload.timestamp ?? rec.timestamp);
        continue;
      }
      if (rec.type === 'turn_context') {
        if (!ir.cwd && payload.cwd) ir.cwd = payload.cwd;
        continue;
      }
      if (rec.type === 'event_msg') {
        const t = payload.type;
        if ((t === 'user_message' || t === 'agent_message') && typeof payload.message === 'string' && payload.message) {
          eventMessages.push({ role: t === 'user_message' ? 'user' : 'assistant', text: payload.message, ts });
        }
        continue;
      }
      if (rec.type !== 'response_item') continue;
      const kind = payload.type;
      if (kind === 'message') {
        const role = payload.role;
        const { text } = flattenContent(
          (payload.content ?? []).map((b) => ({ ...b, type: b.type === 'input_text' || b.type === 'output_text' ? 'text' : b.type })),
        );
        if (role === 'user') {
          // Codex 把 environment_context / user_instructions 也写成 user 消息，它们不是对话
          if (text && !/^<(environment_context|user_instructions|INSTRUCTIONS)[>\s]/.test(text)) {
            ir.messages.push({ role: 'user', text, thinking: '', ts });
          }
        } else if (role === 'assistant' && text) ir.messages.push({ role: 'assistant', text, thinking: '', ts });
      } else if (kind === 'reasoning') {
        const parts = [];
        for (const b of payload.summary ?? []) if (b?.text) parts.push(b.text);
        for (const b of payload.content ?? []) if (b?.text) parts.push(b.text);
        const thinking = parts.join('\n').trim();
        if (thinking) ir.messages.push({ role: 'assistant', text: '', thinking, ts });
      } else if (kind === 'function_call' || kind === 'custom_tool_call') {
        const rawArgs = kind === 'custom_tool_call' ? payload.input ?? payload.arguments : payload.arguments;
        ir.messages.push({
          role: 'assistant',
          text: '',
          thinking: '',
          ts,
          toolCalls: [{
            id: payload.call_id ?? payload.id ?? cryptoRandomId(),
            name: payload.name ?? payload.tool_name ?? kind,
            arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {}),
          }],
        });
      } else if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
        const rawOut = payload.output ?? payload.result ?? '';
        const text = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut);
        ir.messages.push({ role: 'tool', callId: payload.call_id ?? null, text, isError: payload.is_error === true, ts });
      } else if (kind === 'local_shell_call') {
        const action = payload.action ?? {};
        ir.messages.push({
          role: 'assistant',
          text: '',
          thinking: '',
          ts,
          toolCalls: [{ id: payload.call_id ?? cryptoRandomId(), name: 'local_shell', arguments: JSON.stringify(action) }],
        });
      }
    }
    if (!ir.messages.length && eventMessages.length) {
      for (const m of eventMessages) ir.messages.push({ role: m.role, text: m.text, thinking: '', ts: m.ts });
    }
    if (!ir.messages.some((m) => m.role === 'user')) continue;
    if (uuid) ir.id = uuid;
    else ir.id = ir.id.replace(/^rollout-[^-]+-/, '');
    if (!ir.startedAt) ir.startedAt = Date.now();
    const firstUser = ir.messages.find((m) => m.role === 'user');
    ir.title = firstUser ? firstUser.text.slice(0, 40).replace(/\s+/g, ' ') : '(无标题)';
    out.push(ir);
  }
  return out;
}

/** 按来源分派。 */
export function readSessions(source, options = {}) {
  if (source === 'openclaw') {
    const dbs = options.db ? [options.db] : discoverOpenClawDbs(options.root);
    return dbs.flatMap((db) => readOpenClawDb(db));
  }
  if (source === 'pi') return readPiSessions(options.root);
  if (source === 'claude-code') return readClaudeCodeSessions(options.root);
  if (source === 'codex') return readCodexSessions(options.root);
  if (source === 'chatgpt') return readChatgptSessions({ file: options.file, root: options.root });
  throw new Error(`不支持的来源：${source}`);
}

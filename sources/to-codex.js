/**
 * 把 DSH 会话写成 Codex CLI 的 rollout 会话文件。
 *
 * 输出位置与命名遵循 Codex 的约定：
 *   ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<YYYY-MM-DDTHH-mm-ss>-<uuid>.jsonl
 * 记录形态（已用 `codex migrate-rollouts` 实测可被 Codex 0.178 接受）：
 *   { timestamp, type: 'session_meta', payload: { id, timestamp, cwd, originator, cli_version, instructions } }
 *   { timestamp, type: 'response_item', payload: { type: 'message'|'reasoning'|'function_call'|'function_call_output', ... } }
 *   { timestamp, type: 'event_msg', payload: { type: 'user_message', message } }
 *   { timestamp, type: 'turn_context', payload: { cwd, model, effort, summary } }
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLog } from '../engine.js';

/** 新版 Codex 会先扫描 rollout 再迁移；版本号只作元数据，写当前已知版本。 */
const CLI_VERSION = '0.178.0';

/**
 * DSH 事件记录 → Codex rollout 记录。
 * @param {object[]} records - DSH 会话事件（含 session 头）
 * @returns {object[]} Codex rollout 行
 */
export function dshRecordsToCodexRecords(records) {
  const head = records[0] ?? {};
  const uuid = String(head.id ?? '').replace(/^session-/, '') || `00000000-0000-0000-0000-000000000000`;
  const iso = (ms) => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
  const newId = () => crypto.randomUUID();
  const out = [];
  out.push({
    timestamp: iso(head.createdAt),
    type: 'session_meta',
    payload: {
      id: uuid,
      session_id: uuid,
      timestamp: iso(head.createdAt),
      cwd: head.cwd ?? os.homedir(),
      runtime_workspace_roots: [head.cwd ?? os.homedir()],
      originator: 'codex_cli_rs',
      cli_version: CLI_VERSION,
      instructions: null,
    },
  });

  let model = 'unknown';
  let turnId = null;
  let turnStartedAt = null;
  let lastEventAt = null;
  let lastAgentText = null;
  /** Codex 桌面端的线程项来自 event_msg item_completed；工具调用要等结果一起成项。 */
  const pendingCalls = new Map();

  /** 结束当前轮次（Codex 用它生成 thread_turns）。 */
  const completeTurn = (at) => {
    if (!turnId) return;
    const started = turnStartedAt ?? Date.parse(iso(head.createdAt));
    const completed = at ?? started;
    out.push({
      timestamp: iso(completed),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        root_turn_id: turnId,
        turn_id: turnId,
        last_agent_message: lastAgentText ?? '',
        started_at: Math.floor(started / 1000),
        completed_at: Math.floor(completed / 1000),
        duration_ms: Math.max(0, completed - started),
        time_to_first_token_ms: 0,
      },
    });
    turnId = null;
    turnStartedAt = null;
    lastAgentText = null;
  };

  /** 写一条 item_completed 事件（Codex Desktop 的线程时间线就从这里来）。 */
  const emitItem = (ts, item, extra = {}) => {
    out.push({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: uuid,
        turn_id: turnId,
        item,
        ...extra,
        started_at_ms: Date.parse(ts),
        completed_at_ms: Date.parse(ts),
      },
    });
  };

  for (const r of records) {
    const ts = iso(r.time ?? head.createdAt);
    lastEventAt = Date.parse(ts);
    if (r.type === 'request/header') {
      const config = r.data?.header?.config;
      if (config?.model) model = config.model;
      continue;
    }
    if (r.type === 'user/message') {
      // 只写真人输入；runtime-context / skill-catalog 这类注入不是对话内容
      if ((r.data?.source?.kind ?? 'user') !== 'user') continue;
      const text = (r.data?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (!text) continue;
      completeTurn(lastEventAt);
      turnId = newId();
      turnStartedAt = Date.parse(ts);
      lastAgentText = null;
      out.push({
        timestamp: ts,
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_attribution: { turn_id: turnId, turn_trigger: 'composer', parent_turn_id: null, initiating_agent_path: null, root_turn_id: turnId },
          turn_id: turnId,
          root_turn_id: turnId,
          started_at: Math.floor(turnStartedAt / 1000),
          model_context_window: 258400,
          collaboration_mode_kind: 'default',
        },
      });
      out.push({ timestamp: ts, type: 'response_item', payload: { type: 'message', id: `msg_${newId()}`, role: 'user', content: [{ type: 'input_text', text }] } });
      emitItem(ts, {
        type: 'UserMessage',
        id: newId(),
        client_id: newId(),
        content: [{ type: 'text', text, text_elements: [] }],
      });
      out.push({
        timestamp: ts,
        type: 'turn_context',
        payload: { turn_id: turnId, root_turn_id: turnId, cwd: head.cwd ?? os.homedir(), model, effort: 'medium', summary: 'auto' },
      });
      continue;
    }
    if (r.type === 'assistant/message') {
      for (const block of r.data?.message?.content ?? []) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'reasoning' && block.text) {
          out.push({ timestamp: ts, type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: block.text }] } });
        } else if (block.type === 'text' && block.text) {
          out.push({ timestamp: ts, type: 'response_item', payload: { type: 'message', id: `msg_${newId()}`, role: 'assistant', content: [{ type: 'output_text', text: block.text }] } });
          lastAgentText = block.text;
          emitItem(ts, {
            type: 'AgentMessage',
            id: `msg_${newId()}`,
            content: [{ type: 'Text', text: block.text }],
            phase: 'final_answer',
          }, { content_token_count: 0 });
        } else if (block.type === 'tool-call') {
          const callId = block.id ?? `call_${newId()}`;
          const rawArgs = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {});
          out.push({
            timestamp: ts,
            type: 'response_item',
            payload: { type: 'function_call', name: block.name ?? 'tool', arguments: rawArgs, call_id: callId },
          });
          pendingCalls.set(callId, { name: block.name ?? 'tool', rawArgs, startedAt: ts, itemId: `exec-${newId()}` });
        }
      }
      continue;
    }
    if (r.type === 'tool/result') {
      const message = r.data?.message ?? {};
      const text = (message.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
      const callId = message.toolCallId ?? null;
      out.push({ timestamp: ts, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: text } });
      const call = callId ? pendingCalls.get(callId) : null;
      if (callId) pendingCalls.delete(callId);
      const cwd = head.cwd ?? os.homedir();
      let argv;
      try {
        const parsed = JSON.parse(call?.rawArgs ?? '{}');
        argv = typeof parsed?.command === 'string' ? ['/bin/zsh', '-lc', parsed.command] : [call?.name ?? 'tool', call?.rawArgs ?? ''];
      } catch {
        argv = [call?.name ?? 'tool', call?.rawArgs ?? ''];
      }
      emitItem(ts, {
        type: 'CommandExecution',
        id: call?.itemId ?? `exec-${newId()}`,
        process_id: null,
        command: argv,
        cwd: `file://${cwd}`,
        parsed_cmd: [{ type: 'unknown', cmd: argv[argv.length - 1] ?? '' }],
        source: 'unified_exec_startup',
        status: message.isError === true ? 'failed' : 'completed',
        aggregated_output: text,
        exit_code: message.isError === true ? 1 : 0,
        duration: { secs: 0, nanos: 0 },
      });
    }
  }
  completeTurn(lastEventAt);
  return out;
}

/**
 * 把一个 DSH 会话写成 Codex rollout 文件。
 * @param {string} dshLogFile - DSH 的 session.vN.jsonl.zstd
 * @param {object} [options]
 * @param {string} [options.codexHome] - 默认 ~/.codex
 * @param {boolean} [options.dryRun]
 * @returns {{id:string, path:string, lines:number}}
 */
export function writeCodexRolloutFromRecords(records, options = {}) {
  const lines = dshRecordsToCodexRecords(records);
  const head = records[0] ?? {};
  const uuid = String(head.id ?? '').replace(/^session-/, '');
  const when = new Date(Number.isFinite(head.createdAt) ? head.createdAt : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = when.getFullYear();
  const mm = pad(when.getMonth() + 1);
  const dd = pad(when.getDate());
  const stamp = `${when.getFullYear()}-${mm}-${dd}T${pad(when.getHours())}-${pad(when.getMinutes())}-${pad(when.getSeconds())}`;
  const codexHome = path.resolve(options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
  const dir = path.join(codexHome, 'sessions', String(yyyy), mm, dd);
  const file = path.join(dir, `rollout-${stamp}-${uuid}.jsonl`);
  if (!options.dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  return { id: uuid, path: file, lines: lines.length };
}

/**
 * 把一个 DSH 会话日志文件写成 Codex rollout（内部复用 writeCodexRolloutFromRecords）。
 * @param {string} dshLogFile
 * @param {object} [options]
 */
export function writeCodexSession(dshLogFile, options = {}) {
  return writeCodexRolloutFromRecords(readLog(dshLogFile).records, options);
}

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
  for (const r of records) {
    const ts = iso(r.time ?? head.createdAt);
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
      out.push({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      out.push({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } });
      out.push({
        timestamp: ts,
        type: 'turn_context',
        payload: { cwd: head.cwd ?? os.homedir(), model, effort: 'medium', summary: 'auto' },
      });
      continue;
    }
    if (r.type === 'assistant/message') {
      for (const block of r.data?.message?.content ?? []) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'reasoning' && block.text) {
          out.push({ timestamp: ts, type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: block.text }] } });
        } else if (block.type === 'text' && block.text) {
          out.push({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text }] } });
        } else if (block.type === 'tool-call') {
          out.push({
            timestamp: ts,
            type: 'response_item',
            payload: { type: 'function_call', name: block.name ?? 'tool', arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}), call_id: block.id ?? `call_${Math.random().toString(36).slice(2, 12)}` },
          });
        }
      }
      continue;
    }
    if (r.type === 'tool/result') {
      const message = r.data?.message ?? {};
      const text = (message.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
      out.push({ timestamp: ts, type: 'response_item', payload: { type: 'function_call_output', call_id: message.toolCallId ?? null, output: text } });
    }
  }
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
export function writeCodexSession(dshLogFile, options = {}) {
  const records = readLog(dshLogFile).records;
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

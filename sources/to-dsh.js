/**
 * 把中间表示（IR）转换成 DSH 能直接读取的会话日志。
 *
 * 只使用 DSH 事件白名单里的 6 种类型（session / permission-preset / sandbox-mode /
 * approval-policy / turn-start / step-start / user-message / assistant-message /
 * step-end / turn-end），字段结构照抄真实 DSH 日志，避免被读取器判为未知词汇。
 *
 * 工具调用与各家内部事件不搬运：字段语义不同，硬映射只会在 DSH 里渲染成垃圾。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodeSessionLog, checkSessionLogFraming, sessionLogPath, resolveDshHome, discoverSessions } from '../engine.js';

const PROVIDER = 'imported';
const MODEL = 'imported';

/**
 * IR → DSH 事件记录数组。
 * @param {object} ir - { id, cwd, startedAt, messages }
 * @returns {object[]} 记录数组（首条为 session 头）
 */
export function toDshRecords(ir) {
  const sessionId = `session-${String(ir.id).replace(/^session-/, '')}`;
  const createdAt = Number.isFinite(ir.startedAt) ? ir.startedAt : Date.now();
  const records = [
    {
      type: 'session',
      version: 4,
      id: sessionId,
      createdAt,
      cwd: ir.cwd ?? undefined,
      isSeeded: false,
      delegationDepth: 0,
    },
    { type: 'permission/preset', seq: 0, time: createdAt + 1, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time: createdAt + 2, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: createdAt + 3, data: { policy: 'ask' } },
  ];
  let seq = 3;
  let turn = 0;
  let step = 0;
  let open = false;

  const closeTurn = (at) => {
    if (!open) return;
    records.push({ type: 'step/end', seq: seq++, time: at, data: { turn, step } });
    records.push({ type: 'turn/end', seq: seq++, time: at, data: { turn, reason: { kind: 'completed' } } });
    open = false;
  };

  for (const message of ir.messages) {
    const time = Number.isFinite(message.ts) ? message.ts : createdAt;
    if (message.role === 'user') {
      closeTurn(time);
      turn += 1;
      step = 1;
      records.push({ type: 'turn/start', seq: seq++, time, data: { turn } });
      records.push({ type: 'step/start', seq: seq++, time, data: { turn, step } });
      records.push({
        type: 'user/message',
        seq: seq++,
        time,
        data: {
          content: [{ type: 'text', text: message.text }],
          source: { kind: 'user' },
          role: 'user',
          id: crypto.randomUUID(),
        },
        surfaceOp: 'append',
      });
      open = true;
      continue;
    }
    if (message.role === 'assistant') {
      if (!open) {
        turn += 1;
        step = 1;
        records.push({ type: 'turn/start', seq: seq++, time, data: { turn } });
        records.push({ type: 'step/start', seq: seq++, time, data: { turn, step } });
        open = true;
      } else if (step > 1) {
        records.push({ type: 'step/start', seq: seq++, time, data: { turn, step } });
      }
      const content = [];
      if (message.thinking) content.push({ type: 'reasoning', text: message.thinking });
      if (message.text) content.push({ type: 'text', text: message.text });
      records.push({
        type: 'assistant/message',
        seq: seq++,
        time,
        data: {
          turn,
          step,
          message: {
            role: 'assistant',
            content,
            source: { kind: 'model', provider: PROVIDER, model: MODEL },
            id: crypto.randomUUID(),
          },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
          stream: [],
        },
        surfaceOp: 'append',
      });
      // 同一轮里下一条助手消息算新 step
      step += 1;
      continue;
    }
  }
  closeTurn(records[records.length - 1]?.time ?? createdAt);
  return records;
}

/**
 * 把一个 IR 会话写成 DSH 的 session.vN.jsonl.zstd。
 * @param {object} ir
 * @param {object} options
 * @param {string} [options.dshHome]
 * @param {boolean} [options.overwrite]
 * @param {boolean} [options.dryRun]
 * @returns {{id: string, path: string, records: number, skipped?: string}}
 */
export function writeDshSession(ir, options = {}) {
  // 只有助手消息的会话（cron/系统推送）没有用户轮次起点，DSH 里无法成为一个正常对话
  if (!ir.messages.some((m) => m.role === 'user')) {
    return { id: `session-${String(ir.id).replace(/^session-/, '')}`, path: null, records: 0, skipped: '没有用户消息，跳过' };
  }
  const records = toDshRecords(ir);
  const header = records[0];
  const dshHome = resolveDshHome(options.dshHome);
  const target = sessionLogPath(dshHome, header.cwd ?? null, header.id, 4);

  const existing = discoverSessions(dshHome).find((s) => s.id === header.id);
  if (existing && !options.overwrite) {
    return { id: header.id, path: existing.file, records: records.length, skipped: '已存在同名会话（加 --overwrite 覆盖）' };
  }
  if (!options.dryRun) {
    fs.mkdirSync(target.dir, { recursive: true });
    const bytes = encodeSessionLog(records.map((r) => JSON.stringify(r)).join('\n'));
    const framing = checkSessionLogFraming(bytes);
    if (!framing.ok) throw new Error(`生成的日志第一帧不合规：${framing.reason}`);
    fs.writeFileSync(target.file, bytes);
  }
  return { id: header.id, path: target.file, records: records.length };
}

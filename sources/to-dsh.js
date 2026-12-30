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
/**
 * 按 DSH 的 turn/step 嵌套规则自查事件序列，避免写出"能解析但语义非法"的日志。
 * 规则：turn/start 前不得有未闭合的轮次；step/start 必须在已开轮次且无未闭合 step 时出现；
 * step/end 必须有对应 step；turn/end 前必须先 step/end；turn/step 编号必须连续。
 * @param {object[]} records
 * @returns {{ok: boolean, reason?: string}}
 */
/** 合法的"轮次外"事件：会话级元数据，真实日志里就出现在 turn 之前或之间。 */
const TURN_FREE_EVENTS = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'session/title',
  'agent-preset/selected',
  'model/selection',
  'session/end-seed',
]);

export function checkDshGrammar(records) {
  let seqExpected = 0;
  let turn = 0;
  let step = 0;
  let turnOpen = false;
  let stepOpen = false;
  for (const r of records) {
    if (r.type === 'session') continue;
    if (typeof r.seq !== 'number' || r.seq !== seqExpected) {
      return { ok: false, reason: `seq 不连续：期望 ${seqExpected}，实际 ${r.seq}（${r.type}）` };
    }
    seqExpected += 1;
    switch (r.type) {
      case 'turn/start':
        if (turnOpen || stepOpen) return { ok: false, reason: 'turn/start 出现在未闭合的轮次里' };
        if (r.data.turn !== turn + 1) return { ok: false, reason: `turn 编号不连续：期望 ${turn + 1}，实际 ${r.data.turn}` };
        turn = r.data.turn;
        turnOpen = true;
        break;
      case 'step/start':
        if (!turnOpen) return { ok: false, reason: 'step/start 出现在没有打开轮次的时候' };
        if (stepOpen) return { ok: false, reason: 'step/start 出现在未闭合的 step 里' };
        if (r.data.step !== step + 1) return { ok: false, reason: `step 编号不连续：期望 ${step + 1}，实际 ${r.data.step}` };
        if (r.data.turn !== turn) return { ok: false, reason: `step 的 turn 不匹配：期望 ${turn}，实际 ${r.data.turn}` };
        step = r.data.step;
        stepOpen = true;
        break;
      case 'step/end':
        if (!stepOpen) return { ok: false, reason: 'step/end 没有对应的 step/start' };
        if (r.data.step !== step || r.data.turn !== turn) return { ok: false, reason: 'step/end 与当前 step 不匹配' };
        stepOpen = false;
        break;
      case 'turn/end':
        if (!turnOpen) return { ok: false, reason: 'turn/end 没有对应的 turn/start' };
        if (stepOpen) return { ok: false, reason: 'turn/end 之前还有未闭合的 step' };
        turnOpen = false;
        step = 0;
        break;
      default:
        if (!TURN_FREE_EVENTS.has(r.type) && !turnOpen) return { ok: false, reason: `${r.type} 出现在轮次之外` };
    }
  }
  if (turnOpen || stepOpen) return { ok: false, reason: '日志结束时仍有未闭合的 turn/step' };
  return { ok: true };
}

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
  let turnOpen = false;
  let stepOpen = false;
  let stepHasAssistant = false;
  /** 本步内 callId → tool/call 的 seq，用于 tool/result 的 sourceEventSeqs。 */
  const pendingCalls = new Map();

  const closeStep = (at) => {
    if (!stepOpen) return;
    records.push({ type: 'step/end', seq: seq++, time: at, data: { turn, step } });
    stepOpen = false;
  };
  const closeTurn = (at) => {
    if (!turnOpen) return;
    closeStep(at);
    records.push({ type: 'turn/end', seq: seq++, time: at, data: { turn, reason: { kind: 'completed' } } });
    turnOpen = false;
  };
  const openTurn = (at) => {
    turn += 1;
    step = 1;
    records.push({ type: 'turn/start', seq: seq++, time: at, data: { turn } });
    turnOpen = true;
    stepOpen = false;
    stepHasAssistant = false;
    records.push({ type: 'step/start', seq: seq++, time: at, data: { turn, step } });
    stepOpen = true;
    stepHasAssistant = false;
  };

  for (const message of ir.messages) {
    const time = Number.isFinite(message.ts) ? message.ts : createdAt;
    if (message.role === 'user') {
      closeTurn(time);
      openTurn(time);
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
      continue;
    }
    if (message.role === 'tool') {
      // 只认本步里出现过的调用；孤立的工具结果无处归属，丢弃
      const callSeq = message.callId ? pendingCalls.get(message.callId) : null;
      if (callSeq === undefined || callSeq === null) continue;
      pendingCalls.delete(message.callId);
      records.push({
        type: 'tool/result',
        seq: seq++,
        time,
        data: {
          turn,
          step,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: message.callId },
            toolCallId: message.callId,
            content: [{ type: 'text', text: String(message.text ?? '') }],
            isError: message.isError === true,
            id: crypto.randomUUID(),
          },
        },
        sourceEventSeqs: [callSeq],
        surfaceOp: 'append',
      });
      continue;
    }

    if (message.role !== 'assistant') continue;

    if (!turnOpen) openTurn(time);
    // 同一轮里每个 step 只承载一条助手回复：先闭合上一个 step，再开下一个
    else if (stepHasAssistant) {
      closeStep(time);
      step += 1;
      records.push({ type: 'step/start', seq: seq++, time, data: { turn, step } });
      stepOpen = true;
      stepHasAssistant = false;
    }

    const content = [];
    if (message.thinking) content.push({ type: 'reasoning', text: message.thinking });
    if (message.text) content.push({ type: 'text', text: message.text });
    const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
    for (const call of calls) {
      content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments });
    }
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
    // 每个工具调用单独记一条 tool/call，供随后的 tool/result 引用
    for (const call of calls) {
      const callSeq = seq++;
      records.push({ type: 'tool/call', seq: callSeq, time, data: { turn, step, callId: call.id, name: call.name, arguments: call.arguments } });
      if (!pendingCalls.has(call.id)) pendingCalls.set(call.id, callSeq);
    }
    stepHasAssistant = true;
    continue;
  }
  closeTurn(records[records.length - 1]?.time ?? createdAt);
  // External sources such as ChatGPT carry a real title. Imported titles are
  // pinned as user titles (empty messageSeqs) so DSH's title generator does not
  // immediately replace them with a title derived from the first prompt.
  if (ir.pinTitle === true && typeof ir.title === 'string' && ir.title.trim()) {
    records.push({
      type: 'session/title',
      seq: seq++,
      time: (records[records.length - 1]?.time ?? createdAt) + 1,
      data: { title: ir.title.trim(), messageSeqs: [], source: { kind: 'user' } },
    });
  }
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
  const grammar = checkDshGrammar(records);
  if (!grammar.ok) throw new Error(`生成的事件序列不符合 DSH 语法：${grammar.reason}`);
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

/**
 * ChatGPT raw conversation JSON -> shared IR.
 *
 * Supported input:
 *   - one ChatGPT conversation object (`conversation_id` / `id`, `mapping`,
 *     `current_node`, `title`, `create_time`), as in the raw backend export;
 *   - an array of such objects (the official ChatGPT `conversations.json`).
 *
 * Only the active `current_node` ancestry is imported. Other branches are
 * intentionally ignored, matching the built-in DeepSeek chat importer.
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_TITLE_BYTES = 80;

function toMs(value) {
  if (typeof value === 'number') return value < 1e12 ? Math.round(value * 1000) : value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? Math.round(numeric * 1000) : numeric;
  }
  return undefined;
}

/** Truncate to DSH's default title byte budget without splitting UTF-8 code points. */
function trimTitle(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  while (Buffer.byteLength(text, 'utf8') > MAX_TITLE_BYTES) {
    const chars = Array.from(text);
    chars.pop();
    text = chars.join('').trimEnd();
  }
  return text;
}

function isConversation(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && value.mapping && typeof value.mapping === 'object'
    && (typeof value.conversation_id === 'string' || typeof value.id === 'string');
}

/** Return message nodes in root -> current leaf order; fall back to the latest leaf. */
function activePath(conversation) {
  const mapping = conversation.mapping;
  const build = (leaf) => {
    const nodes = [];
    const seen = new Set();
    let id = leaf;
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      nodes.push(mapping[id]);
      id = mapping[id].parent;
    }
    return nodes.reverse();
  };
  if (conversation.current_node && mapping[conversation.current_node]) {
    return build(conversation.current_node);
  }
  const leaves = Object.values(mapping).filter((node) => node && (node.children?.length ?? 0) === 0);
  const stamp = (node) => toMs(node.message?.create_time) ?? 0;
  leaves.sort((a, b) => stamp(b) - stamp(a));
  return leaves[0] ? build(leaves[0].id) : [];
}

function attachmentList(message) {
  return Array.isArray(message?.metadata?.attachments) ? message.metadata.attachments : [];
}

/** Text content with deterministic placeholders for attachment references. */
function messageText(content, attachments = []) {
  const parts = [];
  const referenced = new Set();
  const rawParts = Array.isArray(content?.parts) ? content.parts : [];
  for (const part of rawParts) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.content_type === 'image_asset_pointer') {
      const id = String(part.asset_pointer ?? '').replace(/^sediment:\/\//, '');
      referenced.add(id);
      const file = attachments.find((a) => a?.id === id);
      parts.push(`[图片：${file?.name ?? (id || '未命名图片')}]`);
    }
  }
  const extra = [];
  for (const file of attachments) {
    if (referenced.has(file?.id)) continue;
    const label = file?.mime_type?.startsWith('image/') ? '图片' : '附件';
    extra.push(`[${label}：${file?.name ?? file?.id ?? '未命名'}]`);
  }
  return [...parts, ...(extra.length ? [extra.join('\n')] : [])].join('\n').trim();
}

function thoughtText(content) {
  const entries = Array.isArray(content?.thoughts) ? content.thoughts : [];
  const parts = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (entry.trim()) parts.push(entry.trim());
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const text = String(entry.content || entry.summary || '').trim();
    if (text) parts.push(text);
  }
  return [...new Set(parts)].join('\n');
}

function workItemIds(message) {
  const groups = message?.metadata?.work_activity?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) => Array.isArray(group?.items)
    ? group.items.map((item) => item?.item_id).filter(Boolean)
    : []);
}

function codeCall(node) {
  const message = node.message;
  const content = message.content ?? {};
  const recipient = typeof message.recipient === 'string' && message.recipient ? message.recipient : 'code';
  const source = typeof content.text === 'string' ? content.text : '';
  if (recipient === 'api_tool.call_tool') {
    let payload = null;
    try { payload = JSON.parse(source); } catch { /* keep the raw text below */ }
    const action = typeof payload?.path === 'string' ? payload.path.split('/').filter(Boolean).pop() : null;
    return {
      id: node.id,
      name: action ? `api_tool.${action}` : 'api_tool.call_tool',
      arguments: source || JSON.stringify(payload ?? {}),
      itemIds: workItemIds(message),
    };
  }
  return {
    id: node.id,
    name: recipient,
    arguments: JSON.stringify({ command: source, language: content.language ?? 'unknown' }),
    itemIds: workItemIds(message),
  };
}

function toolIsError(message) {
  try {
    if (message?.metadata?.aggregate_result?.status && message.metadata.aggregate_result.status !== 'success') return true;
    if (message?.content?.content_type === 'code' && typeof message.content.text === 'string') {
      const parsed = JSON.parse(message.content.text);
      return parsed?.error != null;
    }
  } catch {
    /* text outputs aren't necessarily JSON */
  }
  return false;
}

/**
 * Convert one raw ChatGPT conversation object to the shared IR.
 * Returns null when no user/assistant/tool content survives.
 */
export function chatgptConversationToIR(conversation, options = {}) {
  if (!isConversation(conversation)) return null;
  const id = String(conversation.conversation_id ?? conversation.id);
  const startedAt = toMs(conversation.create_time) ?? Date.now();
  const ir = {
    source: 'chatgpt',
    id,
    cwd: null,
    startedAt,
    title: trimTitle(conversation.title),
    pinTitle: true,
    model: typeof conversation.default_model_slug === 'string' ? conversation.default_model_slug : null,
    file: options.file ?? null,
    messages: [],
  };
  const pendingCalls = [];
  let cluster = null;

  const flushCluster = () => {
    if (!cluster) return;
    const { text, thinking, toolCalls, ts } = cluster;
    if (text || thinking || toolCalls.length) {
      ir.messages.push({ role: 'assistant', text, thinking, toolCalls, ts });
    }
    cluster = null;
  };

  for (const node of activePath(conversation)) {
    const message = node.message;
    if (!message || !message.author?.role) continue;
    const role = message.author.role;
    const content = message.content ?? {};
    const kind = content.content_type;
    const ts = toMs(message.create_time) ?? ir.messages[ir.messages.length - 1]?.ts ?? startedAt;

    if (role === 'user') {
      flushCluster();
      const text = messageText(content, attachmentList(message));
      if (text) ir.messages.push({ role: 'user', text, thinking: '', ts });
      continue;
    }

    if (role === 'assistant') {
      if (!cluster) cluster = { text: '', thinking: '', toolCalls: [], ts };
      cluster.ts = Math.max(cluster.ts ?? 0, ts);
      if (kind === 'text' || kind === 'multimodal_text') {
        const text = messageText(content, attachmentList(message));
        if (text) cluster.text += `${cluster.text ? '\n\n' : ''}${text}`;
      } else if (kind === 'thoughts') {
        const thinking = thoughtText(content);
        if (thinking) cluster.thinking += `${cluster.thinking ? '\n' : ''}${thinking}`;
      } else if (kind === 'code') {
        const call = codeCall(node);
        cluster.toolCalls.push({ id: call.id, name: call.name, arguments: call.arguments });
        pendingCalls.push({ id: call.id, itemIds: call.itemIds, parent: node.parent });
      }
      // `reasoning_recap` is only a UI duration label ("思考了 5m 4s"); it is not
      // reasoning content. Unknown content kinds are left out rather than guessed.
      continue;
    }

    if (role === 'tool') {
      flushCluster();
      const ids = new Set(workItemIds(message));
      let index = -1;
      for (let i = pendingCalls.length - 1; i >= 0; i -= 1) {
        if (pendingCalls[i].itemIds.some((item) => ids.has(item))) { index = i; break; }
      }
      if (index < 0) index = pendingCalls.findIndex((call) => call.id === node.parent);
      if (index < 0 && pendingCalls.length === 1) index = 0;
      const call = index >= 0 ? pendingCalls.splice(index, 1)[0] : null;
      const text = typeof content.text === 'string' ? content.text : messageText(content, attachmentList(message));
      ir.messages.push({
        role: 'tool',
        callId: call?.id ?? node.parent ?? null,
        text,
        isError: toolIsError(message),
        ts,
      });
      continue;
    }
  }
  flushCluster();
  if (!ir.messages.some((message) => message.role === 'user')) return null;
  return ir;
}

/** Read one JSON file. Supports a single raw conversation or an array of them. */
export function readChatgptJsonFile(file) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const items = Array.isArray(value) ? value : [value];
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const ir = chatgptConversationToIR(items[i], { file, index: i });
    if (ir) {
      if (!ir.title) ir.title = ir.messages.find((message) => message.role === 'user')?.text.slice(0, 60) ?? '(无标题)';
      out.push(ir);
    }
  }
  return out;
}

/**
 * Read raw ChatGPT conversations from a file or a directory of JSON files.
 *
 * @param {{file?: string, root?: string}} options
 */
export function readChatgptSessions(options = {}) {
  const files = [];
  const add = (file) => {
    try {
      const resolved = path.resolve(file);
      if (!files.includes(resolved)) files.push(resolved);
    } catch {
      /* ignore malformed path */
    }
  };
  if (options.file) add(options.file);
  if (options.root) {
    const resolved = path.resolve(options.root);
    let stat;
    try { stat = fs.statSync(resolved); } catch { stat = null; }
    if (stat?.isFile()) add(resolved);
    else if (stat?.isDirectory()) {
      const walk = (dir, depth) => {
        if (depth > 6) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
            walk(abs, depth + 1);
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) add(abs);
        }
      };
      walk(resolved, 0);
    }
  }
  return files.flatMap((file) => readChatgptJsonFile(file));
}

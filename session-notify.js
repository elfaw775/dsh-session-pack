/**
 * DSH 0.3 侧栏会话列表的跨进程通知桥。
 *
 * DSH Host 把持久化会话的列表结果通过 `sessionController.list()` 提供给前端；
 * 已连接的客户端不会因为磁盘上多了一个 .jsonl.zstd 就自行重新拉列表。
 * DSH 自己的 Session Controller 在 `session/created` / `agent/created` 时发出
 * `api-session/added` 事件，客户端据此更新侧栏。插件直接写日志时没有这些事件，
 * 所以需要一个 Host 进程内的收尾步骤：
 *
 * 1. CLI 在写完后把一条请求原子地放进 `<DSH_HOME>/storages/session-pack/inbox/`；
 * 2. Host 插件轮询这个目录，按需挂载工作区，再发出 `api-session/added`；
 * 3. 浏览器端已有的 Session Manager 会 upsert 这个会话的 summary，无需刷新。
 *
 * 如果 DSH 正在运行但 Host 暂时没在轮询（例如尚未升级/重启），请求会留在队列里；
 * 新插件下次启动时会补处理。`sessionController` 不存在时（旧版 DSH）则安静跳过，
 * 不影响会话已经写入磁盘这一事实。
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const SESSION_REFRESH_VERSION = 1;

export function sessionRefreshInboxDir(dshHome) {
  return path.join(dshHome, 'storages', 'session-pack', 'inbox');
}

function normalizeIds(sessionIds) {
  return [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id)).filter((id) => id.length > 0))];
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 原子写入一条让 Host 刷新会话列表的请求。
 * @param {string} dshHome - DSH 数据目录
 * @param {string[]} sessionIds - 要公告的会话 id
 * @param {{kind?: 'import' | 'refresh'}} [options]
 * @returns {string|null} 写入的请求文件路径
 */
export function enqueueSessionRefresh(dshHome, sessionIds, options = {}) {
  const ids = normalizeIds(sessionIds);
  if (!ids.length) return null;
  const kind = options.kind === 'refresh' ? 'refresh' : 'import';
  const dir = sessionRefreshInboxDir(dshHome);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${process.pid}-${randomUUID()}.json`;
  const target = path.join(dir, name);
  const temp = `${target}.tmp`;
  const request = { version: SESSION_REFRESH_VERSION, kind, createdAt: Date.now(), sessionIds: ids };
  fs.writeFileSync(temp, `${JSON.stringify(request)}\n`, 'utf8');
  // 同目录 rename 是原子的：Host 只会看到完整 JSON，不会读到写了一半的文件。
  fs.renameSync(temp, target);
  return target;
}

/**
 * 通过 DSH 的 Session Summary 事件让已连接客户端 upsert 这些会话。
 * @param {object} ctx - DSH Host 插件上下文
 * @param {string[]} sessionIds
 * @returns {Promise<{ok: boolean, announced: number, announcedIds?: string[], missing?: string[], unsupported?: boolean, error?: string}>}
 */
export async function announceSessionList(ctx, sessionIds) {
  const ids = normalizeIds(sessionIds);
  if (!ids.length) return { ok: true, announced: 0, announcedIds: [], missing: [] };
  if (typeof ctx?.emit !== 'function') {
    return { ok: false, announced: 0, error: 'Host context has no event emitter' };
  }
  let controller;
  try {
    controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
  } catch {
    controller = undefined;
  }
  // DSH 0.2.x 没有这个服务，旧版前端本来也不依赖 DSH 0.3 的 client session-list 订阅。
  if (!controller || typeof controller.list !== 'function') {
    return { ok: true, announced: 0, unsupported: true, reason: 'sessionController.list is unavailable on this DSH version', missing: ids };
  }
  try {
    const value = await controller.list({}, new AbortController().signal);
    const byId = new Map();
    for (const item of value?.items ?? []) {
      if (item && typeof item.sessionId === 'string') byId.set(item.sessionId, item);
    }
    const announcedIds = [];
    const missing = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (!item) {
        missing.push(id);
        continue;
      }
      // 与 dsh-api-session-controller Host 自身在 session/created 时发出的
      // 事件完全一致；客户端 SessionManager 会用同一个 summary 做 upsert。
      ctx.emit('api-session/added', item);
      announcedIds.push(id);
    }
    return { ok: true, announced: announcedIds.length, announcedIds, missing };
  } catch (error) {
    return { ok: false, announced: 0, missing: ids, error: errorText(error) };
  }
}

/**
 * 处理 inbox 里的请求。由 Host 插件定时调用。
 *
 * - `kind: 'import'`：先调用 attach 把会话放入 cwd 对应的工作区，再公告；
 * - `kind: 'refresh'`：只公告（例如只把已有工作区成员状态刷新到侧栏）。
 *
 * 处理完（包括失败并记录警告）会移除请求，避免每 500ms 无限重试。
 * @param {string} dshHome
 * @param {{attach?: (sessionId: string) => Promise<unknown>, announce?: (sessionIds: string[]) => Promise<any>, warn?: (message: string) => void}} [handlers]
 */
export async function processSessionRefreshInbox(dshHome, handlers = {}) {
  const { attach, announce, warn } = handlers;
  const dir = sessionRefreshInboxDir(dshHome);
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return { processed: 0, announced: 0 };
  }
  let processed = 0;
  let announced = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let request;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || parsed.version !== SESSION_REFRESH_VERSION || !Array.isArray(parsed.sessionIds)) throw new Error('invalid session-pack refresh request');
      request = parsed;
    } catch (error) {
      warn?.(`invalid refresh request ${name}: ${errorText(error)}`);
      try {
        fs.renameSync(file, `${file}.invalid`);
      } catch {
        /* 最坏情况是下个 tick 再读一次损坏文件；它不会影响正常请求。 */
      }
      continue;
    }
    const ids = normalizeIds(request.sessionIds);
    if (!ids.length) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* 留给下个 tick */
      }
      continue;
    }
    if (request.kind === 'import' && typeof attach === 'function') {
      for (const id of ids) {
        try {
          await attach(id);
        } catch (error) {
          warn?.(`attach ${id} after CLI import failed: ${errorText(error)}`);
        }
      }
    }
    if (typeof announce === 'function') {
      try {
        const result = await announce(ids);
        announced += Number(result?.announced ?? 0);
        if (result?.ok === false) warn?.(`refresh session list failed: ${result.error ?? 'unknown error'}`);
      } catch (error) {
        warn?.(`refresh session list failed: ${errorText(error)}`);
      }
    }
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      warn?.(`could not remove refresh request ${name}: ${errorText(error)}`);
    }
    processed += 1;
  }
  return { processed, announced };
}

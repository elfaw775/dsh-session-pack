/**
 * DSH workspace registry 合并辅助函数。
 *
 * 这里不直接写 workspace.json，所有 workspace 记录、会话归属、归档/置顶状态变更都通过
 * Host 注入的 workspaceRegistry API 完成，便于单测和复用。
 */
import fs from 'node:fs';
import path from 'node:path';

/** Windows 路径大小写不敏感，统一比较。 */
export function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * 找到本地路径对应的 workspace；不存在时按需创建目录并用官方 registry.create() 创建。
 * 新 workspace 追加到 registry 顺序末尾，避免 create() 默认的“插到最前”改变已有工作区顺序。
 * @param {object} registry - ctx.workspaceRegistry
 * @param {string} targetPath - 目标目录
 * @param {string|undefined} title - 新 workspace 的标题；已有 workspace 不修改标题
 * @param {{createDirs?: boolean}} [options]
 * @returns {Promise<{workspace: object, created: boolean}>}
 */
export async function ensureWorkspaceAtPath(registry, targetPath, title, options = {}) {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('workspace 路径为空');
  let workspace = registry.list().find((w) => samePath(w.path, targetPath));
  if (!workspace) {
    if (!fs.existsSync(targetPath)) {
      if (options.createDirs === false) throw new Error(`workspace 目录不存在：${targetPath}`);
      fs.mkdirSync(targetPath, { recursive: true });
    }
    if (!fs.statSync(targetPath).isDirectory()) throw new Error(`workspace 路径不是目录：${targetPath}`);
    if (typeof registry.resolveByPath === 'function') {
      try {
        workspace = await registry.resolveByPath(targetPath);
      } catch {
        /* 未注册或路径尚未规范化，继续走 create */
      }
    }
    if (!workspace) {
      if (typeof registry.create !== 'function') throw new Error('当前部署没有 workspaceRegistry.create');
      const before = new Set(registry.list().map((w) => w.id));
      workspace = await registry.create(targetPath, title && title.trim() ? title : undefined);
      const created = !before.has(workspace.id);
      if (created && typeof registry.insertBefore === 'function') {
        try {
          await registry.insertBefore(workspace.id, undefined);
        } catch {
          /* 排序失败不影响创建；后续以 registry 实际顺序为准 */
        }
      }
      return { workspace, created };
    }
  }
  return { workspace, created: false };
}

/**
 * 从所有 workspace 移除某个会话（幂等）。用于本机已存在、但 header.cwd 被重新映射的会话。
 * @param {object} registry
 * @param {string} sessionId
 */
export async function detachFromAllWorkspaces(registry, sessionId) {
  for (const workspace of registry.list()) {
    if (typeof workspace.detachSession !== 'function') continue;
    try {
      await workspace.detachSession(sessionId);
    } catch {
      /* detach 是幂等的；某个 workspace 失败时继续处理其余 workspace */
    }
  }
}

/**
 * 还原完成后合并工作区状态。
 *
 * 合并原则：
 * - 本机原本存在的会话：工作区归属 / 归档 / 置顶全部本机优先；只有本次 overwrite 且 cwd 被
 *   重新映射的会话，才按新 cwd/新 workspace 重新对账。
 * - 本次新增的会话：如果有 workspace.json 快照，完全按快照的成员关系；没有快照则沿用旧的
 *   “按 header.cwd 自动挂载”逻辑。
 * - 包里的 workspace 记录按映射后的路径匹配本机 workspace；已有标题与顺序不变，新 workspace
 *   追加到本机顺序末尾。
 *
 * @param {object} report - engine.restore() 返回的报告
 * @param {object} options
 * @param {object} options.registry - ctx.workspaceRegistry
 * @param {(sessionId: string) => Promise<{ok: boolean, error?: string}>} options.attachLegacy - 旧包按 cwd 自动挂载
 * @param {boolean} [options.createWorkspaceDirs=true]
 * @returns {Promise<string[]>} 警告列表
 */
export async function mergeRestoredWorkspaceState(report, options = {}) {
  const { registry, attachLegacy, createWorkspaceDirs = true } = options;
  const notes = [];
  const warn = (message) => {
    if (message) notes.push(message);
  };
  if (!registry) {
    notes.push('当前部署没有工作区注册表（workspaceRegistry）');
    return notes;
  }
  const restored = report.restored ?? [];
  if (!restored.length) return notes;

  // `preexisting` / `cwdChanged` 由 engine 提供；首次还原的会话两者为 false。
  const fresh = restored.filter((item) => item.preexisting !== true);
  const moved = restored.filter((item) => item.preexisting === true && item.cwdChanged === true);
  const freshIds = new Set(fresh.map((item) => item.id));
  const membershipIds = new Set([...fresh, ...moved].map((item) => item.id));
  const summary = {
    mode: 'legacy',
    targetCwd: report.targetCwd ?? null,
    targetRoot: report.targetRoot ?? null,
    freshSessions: fresh.length,
    movedSessions: moved.length,
    attachedSessions: 0,
    archivedSessions: 0,
    pinnedSessions: 0,
  };

  const attachLegacyItems = async (items) => {
    for (const item of items) {
      if (!item.cwd) continue;
      try {
        if (typeof attachLegacy !== 'function') throw new Error('缺少 legacy attach 处理器');
        const attached = await attachLegacy(item.id);
        if (attached?.ok) summary.attachedSessions++;
        else warn(`${item.id}: ${attached?.error ?? '挂载失败'}`);
      } catch (error) {
        warn(`${item.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  // 本机已有的会话被重新映射到别的 cwd：先从旧工作区移除，避免留下失效成员关系。
  for (const item of moved) {
    try {
      await detachFromAllWorkspaces(registry, item.id);
    } catch (error) {
      warn(`${item.id}: 从旧工作区移除失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const snapshot = report.workspaceState;
  if (!snapshot || report.targetCwd) {
    summary.mode = report.targetCwd ? 'single-workspace' : 'legacy';
    await attachLegacyItems([...fresh, ...moved]);
  } else {
    summary.mode = 'snapshot';
    const sourceWorkspaces = snapshot.tables?.workspaces ?? {};
    const order = Array.isArray(snapshot.global?.workspaceIds)
      ? snapshot.global.workspaceIds
      : Object.keys(sourceWorkspaces);
    const sourceToTarget = new Map();

    // 先按快照顺序合并 workspace 记录；已有同路径 workspace 原样复用。
    for (const sourceId of order) {
      const source = sourceWorkspaces[sourceId];
      if (!source) continue;
      let targetPath;
      if (report.targetRoot) {
        targetPath = report.workspacePathMap?.[source.path];
        if (!targetPath) {
          warn(`源工作区 ${source.path} 没有目标路径，已跳过`);
          continue;
        }
      } else {
        targetPath = path.resolve(source.path);
        if (!fs.existsSync(targetPath)) {
          warn(`原工作区目录在本机不存在，已跳过：${targetPath}（跨机器恢复请使用 targetRoot）`);
          continue;
        }
      }
      try {
        const ensured = await ensureWorkspaceAtPath(registry, targetPath, source.title, {
          createDirs: createWorkspaceDirs,
        });
        sourceToTarget.set(sourceId, ensured.workspace);
      } catch (error) {
        warn(`无法合并工作区 ${targetPath}：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 只把本次新增/迁移的会话按快照成员关系挂载；已有会话的本地归属不被覆盖。
    const assigned = new Set();
    for (const sourceId of order) {
      const source = sourceWorkspaces[sourceId];
      const target = sourceToTarget.get(sourceId);
      if (!source || !target) continue;
      const desired = (Array.isArray(source.sessionIds) ? source.sessionIds : []).filter((id) => membershipIds.has(id));
      const existing = new Set(target.sessionIds ?? []);
      const added = [];
      for (const sessionId of desired) {
        if (assigned.has(sessionId)) {
          warn(`会话 ${sessionId} 同时出现在多个源工作区，已跳过重复归属`);
          continue;
        }
        assigned.add(sessionId);
        if (existing.has(sessionId)) continue;
        try {
          await target.attachSession(sessionId);
          added.push(sessionId);
          summary.attachedSessions++;
        } catch (error) {
          warn(`挂载会话失败 ${sessionId} → ${target.path}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // attachSession 会插到最前；这里改为按源顺序追加到已有成员之后。
      for (const sessionId of added) {
        if (typeof target.insertSessionBefore !== 'function') break;
        try {
          await target.insertSessionBefore(sessionId, undefined);
        } catch (error) {
          warn(`调整会话顺序失败 ${sessionId}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // 不在任何源 workspace 里的新会话保持未分组；不按 cwd 自动挂载。
  }

  // 归档 / 置顶只应用到本次新增的会话；本机已有会话的归档和置顶状态保持本机优先。
  if (snapshot) {
    const archived = new Set(Array.isArray(snapshot.global?.archivedSessionIds) ? snapshot.global.archivedSessionIds : []);
    const pinned = new Set(Array.isArray(snapshot.global?.pinnedSessionIds) ? snapshot.global.pinnedSessionIds : []);
    for (const id of [...freshIds].filter((x) => archived.has(x) && pinned.has(x))) {
      warn(`快照同时把会话 ${id} 标记为归档和置顶，已忽略置顶`);
    }
    for (const id of archived) {
      if (!freshIds.has(id)) continue;
      try {
        await registry.archiveSession(id);
        summary.archivedSessions++;
      } catch (error) {
        warn(`恢复归档状态失败 ${id}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // pinSession() 会插到最前；倒序调用可保持包内置顶顺序，并放在本机原有置顶之前。
    const pinOrder = [...pinned].filter((id) => freshIds.has(id) && !archived.has(id));
    for (let i = pinOrder.length - 1; i >= 0; i--) {
      const id = pinOrder[i];
      try {
        await registry.pinSession(id);
        summary.pinnedSessions++;
      } catch (error) {
        warn(`恢复置顶状态失败 ${id}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  report.workspaceMerge = summary;
  return notes;
}

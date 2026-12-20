/**
 * 导入会话的模型路由适配。
 *
 * 本机 DSH Host 提供可用的 provider/model 目录和默认模型；导入会话的日志提供它原来使用的
 * 模型路由。如果原路由在本机不可用，就自动给会话追加一条 model/selection，避免用户逐个
 * 手动切换模型。凭据本身不进入打包件，也不读取或打印任何 key。
 */
import { discoverSessions, readLog, effectiveModelSelection, appendModelSelection } from './engine.js';

/** 只保留 provider / model / reasoningEffort 三个已知字段。 */
export function normalizeSelection(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model) return null;
  const selection = { provider: value.provider, model: value.model };
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort) {
    selection.reasoningEffort = value.reasoningEffort;
  }
  return selection;
}

/**
 * 查询当前 DSH 宿主的模型环境：默认模型 + 每个 provider 可用模型。
 * `listModels()` 返回空（例如没有对应凭据）就视为该 provider 当前不可用。
 *
 * @param context - Host 插件上下文
 * @returns {Promise<{collectedAt: string, platform: string, arch: string, defaultSelection: object|null, providers: Array<{id: string, name: string, models: Array<{id: string, name: string}>, error: string|null}>, warnings: string[]}>}
 */
export async function collectModelEnvironment(context) {
  const environment = {
    collectedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    defaultSelection: null,
    providers: [],
    warnings: [],
  };
  try {
    const defaultModel = context?.get?.('agentDefaultModel');
    environment.defaultSelection = normalizeSelection(defaultModel?.currentSelection?.());
  } catch (error) {
    environment.warnings.push(`读取默认模型失败：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const llm = context?.get?.('llm');
    if (!llm || typeof llm.listProviders !== 'function') {
      environment.warnings.push('当前 Host 没有 llm 服务，无法探测可用模型');
      return environment;
    }
    const infos = llm.listProviders();
    const results = await Promise.all(infos.map(async (info) => {
      try {
        const models = typeof llm.listModels === 'function' ? await llm.listModels(info.id) : [];
        return {
          id: info.id,
          name: info.name ?? info.id,
          models: (Array.isArray(models) ? models : [])
            .filter((model) => model && typeof model.id === 'string')
            .map((model) => ({ id: model.id, name: typeof model.name === 'string' ? model.name : model.id })),
          error: null,
        };
      } catch (error) {
        return {
          id: info.id,
          name: info.name ?? info.id,
          models: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }));
    environment.providers = results;
  } catch (error) {
    environment.warnings.push(`探测模型环境失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return environment;
}

/** 目标宿主是否明确提供该 provider/model。 */
export function isSelectionAvailable(selection, environment) {
  if (!selection) return false;
  return (environment?.providers ?? []).some((provider) =>
    provider.id === selection.provider && provider.models.some((model) => model.id === selection.model));
}

/**
 * 选择导入会话在本机使用的模型：
 * 1. 原 provider/model 可用 → 保持
 * 2. 目标宿主默认模型可用 → 用目标默认
 * 3. 其他可用 provider 也提供同名模型 → 保留模型 id，换路由
 * 4. 任一可用 provider 的第一个模型 → 兜底
 * 5. 都没有 → 不改，交给调用方警告
 */
export function chooseAdaptiveSelection(sourceSelection, environment) {
  const source = normalizeSelection(sourceSelection);
  if (!source) return { action: 'keep', reason: 'no-source-selection', selection: null };
  if (isSelectionAvailable(source, environment)) {
    return { action: 'keep', reason: 'source-route-available', selection: source };
  }
  const preferred = normalizeSelection(environment?.defaultSelection);
  if (preferred && isSelectionAvailable(preferred, environment)) {
    return { action: 'adapt', reason: 'target-default', selection: preferred };
  }
  const sameModelProvider = (environment?.providers ?? [])
    .find((provider) => provider.models.some((model) => model.id === source.model));
  if (sameModelProvider) {
    return {
      action: 'adapt',
      reason: 'same-model-other-provider',
      selection: { provider: sameModelProvider.id, model: source.model },
    };
  }
  const firstProvider = (environment?.providers ?? []).find((provider) => provider.models.length > 0);
  if (firstProvider) {
    return {
      action: 'adapt',
      reason: 'first-available-model',
      selection: { provider: firstProvider.id, model: firstProvider.models[0].id },
    };
  }
  return { action: 'unresolved', reason: 'no-available-target-model', selection: null };
}

/**
 * 把一组会话适配到当前宿主可用模型。
 *
 * - 冷会话：在本机日志末尾追加一条 `model/selection`；
 * - live 且空闲的会话：走 Agent.model.select()（DSH 官方 API），不直接改其文件；
 * - live 且正在运行的会话：跳过，避免改变正在进行的工作；
 * - 原路由当前仍可用：不改；
 * - dryRun 不写文件、不调用 select。
 *
 * @param context - Host 插件上下文
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {string[]} [options.sessionIds] - 省略时扫描全部本机会话
 * @param {boolean} [options.dryRun]
 */
export async function adaptSessionModels(context, options = {}) {
  const dshHome = options.dshHome;
  const dryRun = options.dryRun === true;
  const environment = await collectModelEnvironment(context);
  const wanted = Array.isArray(options.sessionIds) && options.sessionIds.length
    ? new Set(options.sessionIds.map(String))
    : null;
  const items = discoverSessions(dshHome).filter((item) => !wanted || wanted.has(item.id));
  const agents = context?.get?.('agents');
  const report = {
    ok: true,
    dryRun,
    scanned: items.length,
    adapted: 0,
    unchanged: 0,
    skipped: 0,
    unresolved: 0,
    failed: 0,
    environment: {
      collectedAt: environment.collectedAt,
      defaultSelection: environment.defaultSelection,
      providers: environment.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        models: provider.models.map((model) => model.id),
        error: provider.error,
      })),
      warnings: environment.warnings,
    },
    changes: [],
    warnings: [],
  };

  for (const item of items) {
    const agent = agents?.get?.(item.id);
    const live = Boolean(agent);
    let source = null;
    try {
      if (live && agent.model && typeof agent.model.current === 'function') {
        source = normalizeSelection(agent.model.current());
      } else {
        source = effectiveModelSelection(readLog(item.file).records);
      }
    } catch (error) {
      report.failed++;
      report.warnings.push(`${item.id}: 读取模型路由失败：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!source) {
      report.skipped++;
      continue;
    }
    const decision = chooseAdaptiveSelection(source, environment);
    if (decision.action === 'keep') {
      report.unchanged++;
      continue;
    }
    if (decision.action === 'unresolved') {
      report.unresolved++;
      report.warnings.push(
        `${item.id}: 原模型 ${source.provider}/${source.model} 在本机不可用，且没有可用的目标模型`,
      );
      continue;
    }
    if (live && agent.status === 'running') {
      report.skipped++;
      report.warnings.push(`${item.id}: live session is running; model not adapted`);
      continue;
    }
    if (dryRun) {
      report.adapted++;
      report.changes.push({
        id: item.id,
        from: source,
        to: decision.selection,
        reason: decision.reason,
        via: live ? 'agent-api' : 'session-log',
        live,
      });
      continue;
    }
    try {
      if (live) {
        agent.model.select(decision.selection);
        report.changes.push({
          id: item.id,
          from: source,
          to: decision.selection,
          reason: decision.reason,
          via: 'agent-api',
          live: true,
        });
      } else {
        const result = appendModelSelection(item.file, decision.selection);
        report.changes.push({
          id: item.id,
          from: source,
          to: decision.selection,
          reason: decision.reason,
          via: 'session-log',
          live: false,
          seq: result.seq,
        });
      }
      report.adapted++;
    } catch (error) {
      report.failed++;
      report.warnings.push(`${item.id}: 模型适配失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}

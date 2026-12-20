/**
 * dsh-session-pack —— 客户端半边：会话菜单里的一键导出按钮。
 *
 * 加载协议：`window.__ModuleLoader__.load({ id, factory })`，factory 里用 require('react')
 * 取宿主 React，返回 { inject, apply }。
 *
 * 点击流程（两条路，按可靠性降级）：
 *   1. 直接 GET `api/session.pack?sessionId=…` → 拿到 ZIP → 以 Blob 保存。
 *      用 Blob 而不是 `<a download href=…>`：桌面端页面跑在自定义 scheme 下，
 *      相对 URL + download 属性未必触发下载管理器。
 *   2. 该路由不可用（404/401，例如 Host 未注册路由）时，回退到 Host 斜杠命令
 *      `/pack <sessionId>`，ZIP 落到 ~/Downloads/dsh-session-pack 并在 Finder 中选中。
 *
 * 所有失败都写回菜单行（保持菜单打开），不再静默无反应。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-pack',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Host 下载路由的文档相对路径。 */
    const ROUTE = 'api/session.pack';
    /** 导入路由。 */
    const UNPACK_ROUTE = 'api/session.unpack';
    /** 全量打包（写盘，不经浏览器）。 */
    const PACK_ALL_ROUTE = 'api/session.pack-all';
    /** 自检：Host 侧版本与路由状态。 */
    const INFO_ROUTE = 'api/session.pack-info';
    /** 修复历史版本写坏的会话日志。 */
    const REPAIR_ROUTE = 'api/session.repair';
    /** 超过这个体积就不在 JS 里缓冲，改交浏览器下载管理器。 */
    const MAX_BLOB_BYTES = 200 * 1024 * 1024;

    function zipFilename(sessionId) {
      return `dsh-session-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.zip`;
    }

    function fmtBytes(n) {
      const units = ['B', 'KB', 'MB', 'GB'];
      let i = 0;
      let value = Number(n) || 0;
      while (value >= 1024 && i < units.length - 1) {
        value /= 1024;
        i++;
      }
      return `${value.toFixed(value < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
    }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error);
    }

    /** 把底层错误翻译成能指导操作的文案。 */
    function explain(message) {
      if (/EACCES|EPERM|permission denied/i.test(message)) {
        return `${message}\n提示：该路径当前不可写。可以在「导入到本机工作区」里换成有写权限的目录，或升级插件到 1.3.1+（目录创建失败不再中断导入）。`;
      }
      if (/404|401/.test(message)) {
        return `${message}\n提示：Host 侧路由不可用，通常是插件版本比界面旧——重启一次桌面端，或在「插件状态」一行确认版本。`;
      }
      return message;
    }

    /** 用对象 URL 触发下载，避免依赖页面 scheme 对 download 属性的支持。 */
    function saveBlob(blob, filename) {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    /** 大包走浏览器下载管理器（不缓冲）。 */
    function saveByAnchor(sessionId) {
      const anchor = document.createElement('a');
      anchor.href = `${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`;
      anchor.download = zipFilename(sessionId);
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }

    /** 回退：调用 Host 的 /pack 命令，把 ZIP 写进本机输出目录。 */
    async function packViaHostCommand(ctx, sessionId) {
      let remote = null;
      try {
        remote = ctx.remote;
      } catch {
        remote = null;
      }
      if (!remote?.commands?.execute) throw new Error('下载路由不可用，且当前部署没有 host 命令通道');
      const result = await remote.commands.execute(sessionId, `/pack ${sessionId}`);
      if (!result?.ok) throw new Error(result?.error?.message ?? '命令执行失败');
      if (result.value?.kind === 'error') throw new Error(result.value.text ?? '打包失败');
      return '已打包到本机（Finder 中已选中）';
    }

    // 菜单行样式：尺寸与 token 取自宿主 MenuItemButton，类名加本插件前缀。
    const styles = `
.dsp-row { position: relative; }
.dsp-item {
  display: flex; align-items: center; gap: 5px; width: 100%;
  min-height: 24px; padding: 2px 6px; border: none;
  border-radius: var(--dsw-radius-sm); background: transparent;
  cursor: pointer; font-size: 11px; line-height: 17px;
  color: var(--dsw-alias-label-primary); text-align: left;
}
.dsp-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12)); }
.dsp-item:disabled { cursor: default; opacity: .7; }
.dsp-item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsp-item-icon { display: inline-flex; flex: none; width: 14px; height: 14px; align-items: center; justify-content: center; color: var(--dsw-alias-menu-icon, currentColor); }
.dsp-item-error { color: var(--dsw-alias-state-error-primary); }
.dsp-tab { display: flex; flex-direction: column; gap: 12px; }
.dsp-status { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary, inherit); opacity: .85; }
.dsp-drop {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 18px 12px; cursor: pointer; text-align: center;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.45));
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent; transition: background .12s ease, border-color .12s ease;
}
.dsp-drop:hover { background: var(--dsw-alias-bg-l2, rgba(127,127,127,.06)); }
.dsp-drop:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 2px; }
.dsp-drop-active {
  border-color: var(--dsw-alias-brand-primary, currentColor);
  background: var(--dsw-alias-bg-l2, rgba(127,127,127,.1));
}
.dsp-drop-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsp-drop-hint { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary, inherit); opacity: .85; }
.dsp-status-warn { color: var(--dsw-alias-state-error-primary); opacity: 1; }
.dsp-tab-title { margin: 0; font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsp-tab-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, inherit); opacity: .8; }
.dsp-tab-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsp-hidden { display: none; }
.dsp-input {
  flex: 1; min-width: 220px; height: 30px; padding: 0 10px;
  font-size: 12px; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-l1, transparent);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
  border-radius: var(--dsw-radius-sm);
}
.dsp-btn {
  height: 30px; padding: 0 12px; font-size: 12px; cursor: pointer;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-l1, transparent);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
  border-radius: var(--dsw-radius-sm);
}
.dsp-btn:disabled { opacity: .6; cursor: default; }
.dsp-btn-primary { border-color: var(--dsw-alias-brand-primary, currentColor); }
.dsp-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsp-result { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); white-space: pre-wrap; }
.dsp-result-error { color: var(--dsw-alias-state-error-primary); }
.dsp-detail { max-height: 180px; overflow: auto; margin: 6px 0 0; padding: 8px;
  font-size: 11px; line-height: 16px; white-space: pre-wrap;
  background: var(--dsw-alias-bg-l2, rgba(127,127,127,.08)); border-radius: var(--dsw-radius-sm); }
`;

    function PackIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
        h('path', { d: 'M8 2.5v7.5M8 10l-2.6-2.6M8 10l2.6-2.6', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1', strokeLinecap: 'round' }),
      );
    }

    /** 组件需要 ctx 才能走 host 命令回退，因此在 apply 内部构造。 */
    function createMenuItem(ctx) {
      return function PackSessionMenuItem({ sessionId, useMenuOpenState }) {
        // 与宿主内置菜单项一致：menuOpenState 由 slot 恒提供，顶层直接调用。
        const [, setMenuOpen] = useMenuOpenState();
        const [state, setState] = React.useState({ kind: 'idle', text: null });

        const onSelect = async () => {
          if (state.kind === 'busy') return;
          setState({ kind: 'busy', text: '正在打包…' });
          try {
            const response = await fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
              credentials: 'same-origin',
              cache: 'no-store',
            });
            if (response.ok) {
              const size = Number(response.headers.get('content-length') ?? 0);
              if (size > MAX_BLOB_BYTES) saveByAnchor(sessionId);
              else saveBlob(await response.blob(), zipFilename(sessionId));
              setState({ kind: 'idle', text: null });
              setMenuOpen(false);
              return;
            }
            // 只有"路由不存在/未授权"才回退；真正的服务端错误应如实报出。
            if (response.status !== 404 && response.status !== 401) {
              const body = (await response.text()).slice(0, 160);
              throw new Error(`HTTP ${response.status}${body ? `：${body}` : ''}`);
            }
            console.warn('[session-pack] download route unavailable, falling back to host command:', response.status);
            let note;
            try {
              note = await packViaHostCommand(ctx, sessionId);
            } catch (fallbackError) {
              throw new Error(`下载路由不可用（HTTP ${response.status}），命令回退也失败：${messageOf(fallbackError)}`);
            }
            setState({ kind: 'info', text: note });
            setMenuOpen(false);
          } catch (error) {
            setState({ kind: 'error', text: messageOf(error) });
            console.error('[session-pack] export failed:', error);
          }
        };

        const label =
          state.kind === 'busy'
            ? state.text
            : state.kind === 'error'
              ? `导出失败：${state.text}`
              : state.kind === 'info'
                ? state.text
                : '导出会话 ZIP';

        return h(
          'div',
          { className: 'dsp-row' },
          h(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: state.kind === 'error' ? 'dsp-item dsp-item-error' : 'dsp-item',
              disabled: state.kind === 'busy',
              title: state.kind === 'error' ? state.text : '导出该会话为 ZIP',
              onClick: onSelect,
            },
            h('span', { className: 'dsp-item-icon' }, h(PackIcon)),
            h('span', { className: 'dsp-item-label' }, label),
          ),
        );
      };
    }

    /** 设置页「会话导入」tab：上传 ZIP 或填本机路径，交给 Host 还原。 */
    function createImportTab() {
      return function SessionPackTab() {
        const [path, setPath] = React.useState('');
        const [overwrite, setOverwrite] = React.useState(false);
        const [targetCwd, setTargetCwd] = React.useState('');
        const [remapCwd, setRemapCwd] = React.useState(false);
        const [targetRoot, setTargetRoot] = React.useState('');
        const [splitWorkspaces, setSplitWorkspaces] = React.useState(false);
        const [defaultCwd, setDefaultCwd] = React.useState('');
        const [state, setState] = React.useState({ kind: 'idle', text: null });
        const fileRef = React.useRef(null);

        // ---- 导出全部会话
        const [includeMedia, setIncludeMedia] = React.useState(true);
        const [includeJsonl, setIncludeJsonl] = React.useState(false);
        const [exportState, setExportState] = React.useState({ kind: 'idle', text: null });
        const [hostInfo, setHostInfo] = React.useState({ kind: 'loading' });
        const [dragOver, setDragOver] = React.useState(false);
        const [repairState, setRepairState] = React.useState({ kind: 'idle', text: null });

        const repairLogs = async (dryRun) => {
          setRepairState({ kind: 'busy', text: dryRun ? '正在检查…' : '正在修复…' });
          try {
            const response = await fetch(REPAIR_ROUTE, {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ dryRun }),
            });
            const payload = await response.json().catch(() => null);
            if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
            const head = `扫描 ${payload.scanned} 个会话：损坏 ${payload.broken} 个，${payload.dryRun ? '可修复' : '已修复'} ${payload.repaired} 个${payload.failed ? `，失败 ${payload.failed} 个` : ''}`;
            setRepairState({
              kind: payload.failed ? 'error' : 'done',
              text: head,
              detail: payload.details?.length ? payload.details.join('\n') : null,
            });
          } catch (error) {
            setRepairState({ kind: 'error', text: explain(messageOf(error)) });
          }
        };

        React.useEffect(() => {
          let alive = true;
          fetch(INFO_ROUTE, { credentials: 'same-origin', cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
            .then((info) => {
              if (!alive) return;
              setHostInfo({ kind: 'ok', info });
              if (info?.defaultTargetCwd) setDefaultCwd(info.defaultTargetCwd);
            })
            .catch((error) => { if (alive) setHostInfo({ kind: 'down', error: messageOf(error) }); });
          return () => { alive = false; };
        }, []);

        const exportAll = async () => {
          setExportState({ kind: 'busy', text: '正在打包全部会话，100+ 个会话可能需要约 1 分钟…' });
          try {
            const response = await fetch(PACK_ALL_ROUTE, {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ includeMedia, includeJsonl }),
            });
            const payload = await response.json().catch(() => null);
            if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
            setExportState({
              kind: 'done',
              text: `已导出 ${payload.sessions} 个会话（${payload.records} 条记录，${fmtBytes(payload.bytes)}），耗时 ${(payload.durationMs / 1000).toFixed(1)}s`,
              detail: payload.zipPath,
            });
          } catch (error) {
            setExportState({ kind: 'error', text: explain(messageOf(error)) });
          }
        };

        const applyResult = (payload) => {
          if (!payload?.ok && payload?.error) {
            setState({ kind: 'error', text: payload.error });
            return;
          }
          const parts = [`还原 ${payload.restored} 个会话`];
          if (payload.skipped) parts.push(`跳过 ${payload.skipped} 个（已存在）`);
          if (payload.failed) parts.push(`失败 ${payload.failed} 个`);
          if (payload.attachments) parts.push(`附件 ${payload.attachments} 个`);
          setState({
            kind: payload.failed && !payload.restored ? 'error' : 'done',
            text: parts.join('，'),
            detail: payload.detail ?? null,
            workspaces: payload.workspaces ?? [],
          });
        };

        const post = async (init) => {
          setState({ kind: 'busy', text: '正在导入…' });
          try {
            const { url: target, ...rest } = init;
            const response = await fetch(target ?? UNPACK_ROUTE, { method: 'POST', credentials: 'same-origin', cache: 'no-store', ...rest });
            if (!response.ok && response.status !== 200) {
              const body = await response.text();
              throw new Error(`HTTP ${response.status}${body ? `：${body.slice(0, 160)}` : ''}`);
            }
            applyResult(await response.json());
          } catch (error) {
            setState({ kind: 'error', text: explain(messageOf(error)) });
          }
        };

        /**
         * 导入一个 File（来自文件选择器或拖拽）。
         * Electron 的 File 带原生 path，此时直接按路径导入：大包不必过一遍浏览器内存，
         * 也不受 HTTP 请求体上限限制；拿不到路径（纯浏览器环境）才走二进制上传。
         */
        const importFile = async (file) => {
          if (!file) return;
          const nativePath = typeof file.path === 'string' && file.path ? file.path : null;
          try {
            if (nativePath) {
              await post({
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  zipPath: nativePath,
                  overwrite,
                  targetCwd: remapCwd ? targetCwd.trim() || undefined : undefined,
                  targetRoot: splitWorkspaces ? targetRoot.trim() || undefined : undefined,
                }),
              });
              return;
            }
            const bytes = await file.arrayBuffer();
            const params = [];
            if (overwrite) params.push('overwrite=1');
            if (remapCwd && targetCwd.trim()) params.push(`targetCwd=${encodeURIComponent(targetCwd.trim())}`);
            if (splitWorkspaces && targetRoot.trim()) params.push(`targetRoot=${encodeURIComponent(targetRoot.trim())}`);
            const url = params.length ? `${UNPACK_ROUTE}?${params.join('&')}` : UNPACK_ROUTE;
            await post({ url, headers: { 'content-type': 'application/zip' }, body: bytes });
          } catch (error) {
            setState({ kind: 'error', text: explain(messageOf(error)) });
          }
        };

        const importPath = () => {
          const value = path.trim();
          if (!value) {
            setState({ kind: 'error', text: '请填写 ZIP 的本机路径' });
            return;
          }
          return post({
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              zipPath: value,
              overwrite,
              targetCwd: remapCwd ? targetCwd.trim() || undefined : undefined,
              targetRoot: splitWorkspaces ? targetRoot.trim() || undefined : undefined,
            }),
          });
        };

        const busy = state.kind === 'busy';
        const onDrop = (event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragOver(false);
          if (busy) return;
          const file = event.dataTransfer?.files?.[0];
          if (!file) {
            setState({ kind: 'error', text: '没有识别到文件，请拖入一个 .zip 压缩包' });
            return;
          }
          importFile(file);
        };
        const dropZone = h(
          'div',
          {
            className: dragOver ? 'dsp-drop dsp-drop-active' : 'dsp-drop',
            onClick: () => fileRef.current?.click(),
            onDragOver: (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!busy) setDragOver(true);
            },
            onDragLeave: () => setDragOver(false),
            onDrop,
            role: 'button',
            tabIndex: 0,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') fileRef.current?.click();
            },
          },
          h('div', { className: 'dsp-drop-title' }, dragOver ? '松开即可导入' : '把 ZIP 拖到这里'),
          h('div', { className: 'dsp-drop-hint' }, busy ? '正在导入，请稍候…' : '也可以点击这里选择文件；拖入的包会按本机路径直接导入'),
        );

        return h(
          'div',
          { className: 'dsp-tab' },
          h(
            'div',
            { className: hostInfo.kind === 'ok' ? 'dsp-status' : 'dsp-status dsp-status-warn' },
            hostInfo.kind === 'loading'
              ? '正在检查插件状态…'
              : hostInfo.kind === 'down'
                ? `未就绪：${hostInfo.error}（Host 侧插件可能未加载，请重启桌面端）`
                : `就绪 · ${hostInfo.info.routes.length} 条路由 · zstd ${hostInfo.info.zstd} · 输出 ${hostInfo.info.outDir}${hostInfo.info.version ? ` · Host v${hostInfo.info.version}` : ''}`,
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h(
              'button',
              { type: 'button', className: 'dsp-btn', onClick: () => window.location.reload() },
              '刷新界面',
            ),
            h(
              'span',
              { className: 'dsp-tab-hint' },
              '重载页面（不重启应用）。注意：换成新的插件文件后仍需重启应用——客户端 bundle 在启动时快照，重载页面不会换成新代码。',
            ),
          ),
          h('h3', { className: 'dsp-tab-title' }, '导出全部会话'),
          h(
            'p',
            { className: 'dsp-tab-hint' },
            '把所有会话打成一个 ZIP，写入本机输出目录并在 Finder 中选中。不走浏览器下载——全量包可能有数百 MB。',
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h(
              'button',
              { type: 'button', className: 'dsp-btn dsp-btn-primary', disabled: exportState.kind === 'busy', onClick: exportAll },
              '导出全部会话',
            ),
            h(
              'label',
              { className: 'dsp-check' },
              h('input', { type: 'checkbox', checked: includeMedia, onChange: (e) => setIncludeMedia(e.target.checked) }),
              '包含图片附件',
            ),
            h(
              'label',
              { className: 'dsp-check' },
              h('input', { type: 'checkbox', checked: includeJsonl, onChange: (e) => setIncludeJsonl(e.target.checked) }),
              '包含解压 JSONL（体积约 4 倍）',
            ),
          ),
          exportState.kind === 'idle'
            ? null
            : h(
                'div',
                { className: exportState.kind === 'error' ? 'dsp-result dsp-result-error' : 'dsp-result' },
                exportState.text,
                exportState.detail ? h('pre', { className: 'dsp-detail' }, exportState.detail) : null,
              ),
          h('h3', { className: 'dsp-tab-title' }, '导入会话'),
          h(
            'p',
            { className: 'dsp-tab-hint' },
            '导入由「导出会话 ZIP」或 /pack 生成的压缩包；包内的 workspace.json 会和当前工作区状态合并，已有工作区、会话归属及归档/置顶状态本机优先。导入会话的模型路由在本机不可用时会自动切到当前宿主的默认可用模型。',
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h('input', {
              ref: fileRef,
              type: 'file',
              accept: '.zip,application/zip',
              className: 'dsp-hidden',
              onChange: (event) => {
                const file = event.target.files?.[0];
                importFile(file);
                event.target.value = '';
              },
            }),
            h(
              'label',
              { className: 'dsp-check' },
              h('input', { type: 'checkbox', checked: overwrite, onChange: (e) => setOverwrite(e.target.checked) }),
              '覆盖已存在会话',
            ),
          ),
          dropZone,
          h(
            'div',
            { className: 'dsp-tab-row' },
            h('input', {
              type: 'text',
              className: 'dsp-input',
              placeholder: '或填写 ZIP 的本机路径，例如 ~/Downloads/dsh-session-xxx.zip',
              value: path,
              onChange: (e) => setPath(e.target.value),
            }),
            h('button', { type: 'button', className: 'dsp-btn', disabled: busy, onClick: importPath }, '从路径导入'),
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h(
              'label',
              { className: 'dsp-check' },
              h('input', {
                type: 'checkbox',
                checked: remapCwd,
                onChange: (e) => {
                  const checked = e.target.checked;
                  setRemapCwd(checked);
                  if (checked) setSplitWorkspaces(false);
                },
              }),
              '导入到单个本机工作区（全部会话放一起）',
            ),
            h('input', {
              type: 'text',
              className: 'dsp-input',
              disabled: !remapCwd,
              placeholder: defaultCwd || '例如 /Users/<username>',
              value: targetCwd || (remapCwd ? defaultCwd : ''),
              onChange: (e) => setTargetCwd(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h(
              'label',
              { className: 'dsp-check' },
              h('input', {
                type: 'checkbox',
                checked: splitWorkspaces,
                onChange: (e) => {
                  const checked = e.target.checked;
                  setSplitWorkspaces(checked);
                  if (checked) setRemapCwd(false);
                },
              }),
              '按原 workspace 拆分到目标根目录',
            ),
            h('input', {
              type: 'text',
              className: 'dsp-input',
              disabled: !splitWorkspaces,
              placeholder: '例如 D:\\work\\imported',
              value: targetRoot,
              onChange: (e) => setTargetRoot(e.target.value),
            }),
          ),
          h(
            'p',
            { className: 'dsp-tab-hint' },
            '跨机器导入建议使用「拆分到目标根目录」：每个原 workspace 会在根目录下建立一个同名子工作区（例如 .../DSH/test），并按包内 workspace.json 合并。已有工作区、已有会话的归属/归档/置顶状态本机优先；只使用「单个本机工作区」时全部会话会归到同一工作区。',
          ),
          h('h3', { className: 'dsp-tab-title' }, '修复会话日志'),
          h(
            'p',
            { className: 'dsp-tab-hint' },
            '早期版本（≤1.3.2）导入时会话日志被压成单帧，DSH 会报「first frame is not exactly one header line」。这里按 DSH 规则重新分帧，内容不变。',
          ),
          h(
            'div',
            { className: 'dsp-tab-row' },
            h('button', { type: 'button', className: 'dsp-btn dsp-btn-primary', disabled: repairState.kind === 'busy', onClick: () => repairLogs(false) }, '检查并修复'),
            h('button', { type: 'button', className: 'dsp-btn', disabled: repairState.kind === 'busy', onClick: () => repairLogs(true) }, '只检查'),
          ),
          repairState.kind === 'idle'
            ? null
            : h(
                'div',
                { className: repairState.kind === 'error' ? 'dsp-result dsp-result-error' : 'dsp-result' },
                repairState.text,
                repairState.detail ? h('pre', { className: 'dsp-detail' }, repairState.detail) : null,
              ),
          busy || state.kind === 'error' || state.kind === 'done'
            ? h(
                'div',
                { className: state.kind === 'error' ? 'dsp-result dsp-result-error' : 'dsp-result' },
                state.text,
                state.detail ? h('pre', { className: 'dsp-detail' }, state.detail) : null,
              )
            : null,
        );
      };
    }

    return {
      inject: ['slots', 'remote'],
      apply(ctx) {
        // 拖到非拖拽区时阻止默认行为，否则桌面端会直接打开该文件、把界面顶掉
        ctx.effect(() => {
          const guard = (event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
          };
          window.addEventListener('dragover', guard);
          window.addEventListener('drop', guard);
          return () => {
            window.removeEventListener('dragover', guard);
            window.removeEventListener('drop', guard);
          };
        }, 'session-pack: drag guard');

        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.plugin = 'dsh-session-pack';
          style.textContent = styles;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'session-pack: styles');

        const PackSessionMenuItem = createMenuItem(ctx);
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
          ctx.slots.register(
            {
              name: 'sidebar.workspaces.session.menu.item',
              id: 'session-pack.export',
              order: 500,
            },
            PackSessionMenuItem,
          ),
        );

        // 设置 → 插件 里的「会话导入」tab
        ctx.slots.inject('settings.plugins.tab', () =>
          ctx.slots.register(
            {
              name: 'settings.plugins.tab',
              id: 'session-pack.import',
              order: 20,
              label: () => '会话打包',
            },
            createImportTab(),
          ),
        );
      },
    };
  },
});

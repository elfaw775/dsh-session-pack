---
name: dsh-session-pack
description: "Move conversations between DeepSeek Harness (DSH) and Codex, or archive DSH sessions. Use when the user asks to import a Codex session into DSH / 把 Codex 会话导入 DSH / 同步到 DeepSeek, to export a DSH session into Codex / 把这段对话导入 Codex / 在 Codex 里看 DSH 会话, or to pack / archive / 打包 all DSH sessions into a ZIP."
---

# DSH Session Pack

`dsh_session_pack` MCP server（本插件提供）在这些工具里暴露能力：

- `list_dsh_sessions` — 列出本机 DSH 会话（id、标题、工作区、消息数）
- `list_codex_sessions` — 列出本机 Codex 会话
- `export_dsh_session_to_codex` — 把一个 DSH 会话导出成 Codex 线程（写 rollout → 补 `state_5.sqlite` 的 threads 行 → 跑 `codex migrate-rollouts --apply`）
- `import_dsh_zip_to_codex` — 直接从 ZIP 压缩包导入：包里每个 DSH 会话（`session.v4.jsonl.zstd` / `.jsonl`）转成一个 Codex 线程；需要传入 ZIP 的本地路径
- `import_codex_session_to_dsh` — 把一个 Codex 会话导入 DSH（写 DSH 日志，并尽量挂到工作区）
- `pack_dsh_sessions` — 打包一个或全部 DSH 会话为 ZIP
- `set_default_workspace` — 设置/清除“导入默认工作区”（一个文件夹）：之后批量导入的 Codex 线程 / DSH 会话都落在这里，目录和 DSH 工作区不存在会自动创建

## 使用要点

1. 用户给的是标题/描述时，先调 `list_dsh_sessions` / `list_codex_sessions` 找到 id，再调导出/导入。
1b. 用户说「把这个 ZIP 导入 Codex」时，调 `import_dsh_zip_to_codex`，参数是 ZIP 文件路径（`~/Downloads/...zip` 也可以）；同 id 线程已存在默认跳过，传 `replace: true` 覆盖。
1c. 用户说「这些会话都放到某个文件夹 / 工作区」，先调 `set_default_workspace { path }`；之后不带 `cwd` 的导入都会用这个默认工作区。`cwd` 参数仍优先。
2. 导出后如果工具返回 `busy`（“线程被 Codex 占用”），说明该线程正在 Codex 界面里打开着，请用户退出 Codex 桌面端后重试。
3. 新导出的 Codex 线程如果没立刻出现在侧边栏，让 Codex 重启/刷新一次；线程 id 就是工具返回的 `codexSessionId`。
4. 导入 DSH 后若给出 `attach.attached=false`，与会话所在工作区有关：可以请用户在 DSH 设置页用「导入会话」或重启 DSH 再查看。
5. 只做转换，不修改源会话：DSH → Codex 生成的是新的 Codex 线程；Codex → DSH 生成的是新的 DSH 会话（同 id 时需 `overwrite`）。

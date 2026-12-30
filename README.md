<h1 align="center">dsh-session-pack</h1>

<p align="center">
  <img src="icon.svg" alt="dsh-session-pack" width="96">
</p>

<p align="center">
  面向 DeepSeek Harness（DSH）的会话打包、还原与跨工具迁移插件
</p>

<p align="center">
  <a href="https://github.com/elfaw775/dsh-session-pack/stargazers"><img src="https://img.shields.io/github/stars/elfaw775/dsh-session-pack?style=flat&label=Stars&labelColor=2A3B4C&color=60A5FA" alt="Stargazers"></a>
  <a href="https://github.com/elfaw775/dsh-session-pack/network/members"><img src="https://img.shields.io/github/forks/elfaw775/dsh-session-pack?style=flat&label=Forks&labelColor=2A3B4C&color=60A5FA" alt="Forks"></a>
  <a href="https://www.npmjs.com/package/dsh-session-pack"><img src="https://img.shields.io/npm/v/dsh-session-pack?style=flat&label=npm&labelColor=2A3B4C&color=60A5FA" alt="npm"></a>
  <a href="https://www.npmjs.com/package/dsh-session-pack"><img src="https://img.shields.io/npm/dm/dsh-session-pack?style=flat&label=Downloads&labelColor=2A3B4C&color=60A5FA" alt="Downloads"></a>
  <a href="https://github.com/elfaw775/dsh-session-pack/blob/main/LICENSE"><img src="https://img.shields.io/github/license/elfaw775/dsh-session-pack?style=flat&label=License&labelColor=2A3B4C&color=60A5FA" alt="License"></a>
  <br><br>
  <a href="https://star-history.com/#elfaw775/dsh-session-pack"><img src="https://api.star-history.com/badge?repo=elfaw775/dsh-session-pack&theme=dark" alt="Star History Rank" style="height: 30px; vertical-align: middle;"></a>
</p>

## 简介

dsh-session-pack 是 DeepSeek Harness（DSH）的会话打包、还原与跨工具迁移插件。它能把单个会话、整个工作区或**全部会话**打包成一个 ZIP，带到另一台机器后再从 ZIP 完整还原；也支持把 OpenClaw、Pi、Claude Code、Codex、ChatGPT 的会话转成 DSH 会话，或把 DSH 会话写回 Codex。所有解析、打包与还原都在本机完成，不上传任何会话内容与凭据。

## 主要功能

- **一键打包全部会话**：单会话 / 当前工作区 / 全部会话 → 一个 ZIP，包含可读对话稿 `transcript.md`、无损原始日志、图片附件、元数据与索引。
- **从 ZIP 完整还原**：会话、附件、工作区（含归档 / 置顶状态）一并恢复；还原后自动挂载到侧边栏。
- **图形界面**：设置 → 插件 →「会话打包」tab 一键导出全部、拖拽导入；侧边栏会话 `⋯` 菜单「导出会话 ZIP」。
- **跨机器导入**：原工作区在本机不存在时自动改挂默认工作区并自动新建；`targetRoot` 可按原工作区目录名拆分到多个目录。
- **自动适配模型路由**：原 provider/model 在本机不可用时自动追加 `model/selection`，切到当前宿主默认模型。
- **跨工具迁移**：OpenClaw、Pi、Claude Code、Codex ↔ DSH；支持 ChatGPT raw conversation JSON（`mapping`/`current_node`）→ DSH；Codex 侧提供 Codex 插件（MCP server + skill）。
- **零外部依赖、全本地**：ZIP 读写与 zstd 分帧均为自带的纯 JS 实现，Windows / macOS 通用。

## 与内置导出的关系

| 能力 | 内置 `/export` | 本插件 `/pack` |
| --- | --- | --- |
| 单会话打包 | ✅ 浏览器下载 | ✅ 写到磁盘并可定位 |
| 多会话 / 工作区 / 全部会话 → 一个包 | ❌ | ✅ |
| 可读对话稿 `transcript.md` | ❌ | ✅ |
| 从 ZIP 还原会话 + 附件 + 工作区 | ❌ | ✅ |
| 模型可调用（工具） | ❌ | ✅ |

## 安装与更新

### DSH 插件

```bash
dsh plugin --profile desktop add dsh-session-pack
```

首次安装还需在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾启用：

```yaml
- insert:
    - id: session-pack
      name: 'dsh-session-pack'
```

**新增或修改插件后重启 DSH 桌面端**即可生效（客户端 bundle 在启动时扫描）。也可以离线安装：`pnpm pack` → `dsh plugin add ./dsh-session-pack-<version>.tgz`。

### Codex 插件

```bash
codex plugin marketplace add elfaw775/dsh-session-pack
codex plugin add dsh-session-pack@dsh-session-pack
# 重启 Codex 桌面端
```

装好后 Codex 会得到 MCP server `dsh_session_pack` 的 7 个工具：`list_dsh_sessions`、`list_codex_sessions`、`export_dsh_session_to_codex`、`import_codex_session_to_dsh`、`pack_dsh_sessions`、`import_dsh_zip_to_codex`、`set_default_workspace`。在 Codex 对话里直接说「把这条 DSH 会话导出到 Codex」「把 Codex 的某个会话导进 DSH」「打包所有 DSH 会话」即可。

### 命令行

已发布到 npm：[`dsh-session-pack`](https://www.npmjs.com/package/dsh-session-pack)

```bash
npx dsh-session-pack pack --all --out ./sessions
npx dsh-session-pack restore <zip>
npx dsh-session-pack import --source codex --list
npx dsh-session-pack import --source chatgpt --file <chatgpt-raw.json> --list
npx dsh-session-pack export --to codex --session <id前缀>
```

## 快速上手

### 斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/pack` | 打包当前会话 |
| `/pack all` | 打包全部会话（一个 ZIP） |
| `/pack workspace` | 打包当前工作区的会话 |
| `/pack <id前缀>` | 打包指定会话 |
| `/pack list` | 列出已生成的压缩包 |
| `/pack peek <zip>` | 查看压缩包内容（只读） |
| `/pack restore <zip>` | 从 ZIP 还原（`--dry-run` / `--overwrite` / `--target-root <目录>` / `--target-cwd <目录>`） |
| `/pack attach-all [<工作区路径>]` | 批量挂载未分组的会话 |
| `/pack adapt-models [--dry-run]` | 把现有会话的模型路由适配到当前宿主 |
| `/pack doctor` / `/pack repair` | 自检 / 修复会话日志分帧 |

共用开关：`--raw`（额外放入解压后的 JSONL，约原件 4 倍体积）、`--no-media`（不含图片）。

### 设置页「会话打包」tab

设置 → **插件** → **会话打包**：

- **导出全部会话** —— 在 worker 线程里执行，不阻塞 Host；写到 `outDir`（默认 `~/Downloads/dsh-session-pack/`）并定位文件。可选包含图片附件 / 解压 JSONL。
- **导入会话** —— 把 ZIP **拖进投放区**、点选文件，或填 Host 本机路径；可选「覆盖已存在会话」、指定「导入到本机工作区」、或「按原 workspace 拆分到目标根目录」。
- **修复日志** —— 检查 / 修复会话日志的 zstd 分帧。

### 模型工具

`pack_sessions`、`restore_sessions`、`attach_session`、`attach_all_sessions`、`adapt_session_models`、`unarchive_sessions`、`pack_diagnostics` —— 与斜杠命令共用同一套实现。

## ZIP 结构

```text
dsh-pack-<范围>-<时间戳>.zip
├── index.md / index.json                 # 总索引（token、附件、校验和、模型路由）
├── workspace.json                        # 工作区快照（按打包范围过滤）
├── <工作区slug>/<session-id>/
│   ├── transcript.md                     # 可读对话稿
│   ├── session.v4.jsonl.zstd             # 原始日志，逐字节无损
│   ├── session.v4.jsonl                  # 仅 --raw
│   └── meta.json                         # 模型、token、沙箱策略、附件清单
├── media/<sha256>.<ext>                  # 附件（内容寻址，可回填）
└── files/...                             # 内置导出写入的普通文件附件
```

## 还原说明

- 会话写回 `$DSH_HOME/sessions/<工作区slug>/<session-id>/session.vN.jsonl.zstd`，路径按 DSH 自己的 `projectKey` / `encodeSegment` 算法推导。
- 附件按 sha256 回填到 `attachments/v1/objects/`。
- 已存在的会话默认**跳过**，加 `--overwrite` 才覆盖。
- 包内带 `workspace.json` 时，通过 DSH 官方 `workspaceRegistry` API **合并**：已有工作区保留本机标题与顺序；已有会话的归属、归档、置顶本机优先，新会话按快照恢复；只增不删，不修改无关工作区。
- 跨机器导入（如 Mac → Windows）：原工作区在本机不存在时自动改挂默认工作区（配置项 `defaultWorkspace`，或设置页「导入到本机工作区」）；`targetRoot` 按原工作区目录名拆分到多个目录。
- 模型路由自动适配：原 provider/model 本机不可用时追加一条 `model/selection` 切到当前宿主默认模型，不改历史记录。
- 兼容内置 `/export` 生成的包（只有 `session.vN.jsonl` 时重新压成 zstd）。

## 跨工具迁移

| 工具 | 读（→ DSH） | 写（DSH →） |
| --- | --- | --- |
| OpenClaw（SQLite） | ✅ | — |
| Pi（JSONL） | ✅ | — |
| Claude Code（JSONL） | ✅ | — |
| Codex（rollout JSONL） | ✅ | ✅ Codex 插件（MCP + skill） |
| ChatGPT raw conversation JSON | ✅（当前 `current_node` 分支） | — |

```bash
dsh-session-pack import --source openclaw --list
dsh-session-pack import --source claude-code --session <id前缀> --cwd <工作区>
dsh-session-pack import --source chatgpt --file <chatgpt-raw.json> --cwd <工作区>
dsh-session-pack import --source chatgpt --root <包含 JSON 的目录> --list
dsh-session-pack export --to codex --session <id前缀>
```

CLI 的 `import` 写完会话后，会在 `$DSH_HOME/storages/session-pack/inbox/` 放一条刷新请求。运行中的 DSH 0.3 Host 会在约半秒内把它挂到 cwd 对应的工作区，并通过 Session Controller 的 summary 通知已连接的客户端更新侧栏，不需要手动刷新或重启；DSH 未运行时会留到下次启动处理。DSH 内的 `/pack restore`、`restore_sessions`、`/pack attach`、`attach_session`、`attach_all_sessions` 也会发出同样的客户端更新。旧版 DSH 若没有 `sessionController.list` 就只完成写盘/挂载，不支持即时侧栏刷新。

ChatGPT 来源支持单个 raw conversation 对象，也支持官方 `conversations.json` 的数组。只沿 `current_node` → root 的活动分支导入；保留用户/助手文本、思考摘要、工具调用与已保存的工具输出。附件只有引用元数据时会保留 `[图片：文件名]` / `[附件：文件名]` 占位，无法从 JSON 单独还原二进制文件；ChatGPT 存档中已截断的工具输出也无法补回。

完整的格式细节、更新记录与排障说明见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

## 本地开发

要求 Node.js >= 22.15，无需安装任何 npm 依赖。

```bash
git clone https://github.com/elfaw775/dsh-session-pack.git
cd dsh-session-pack

node cli.js pack <会话id或前缀> --out ./try      # 打包指定会话
node cli.js peek ./try/xxx.zip                   # 查看包内容
node cli.js restore ./try/xxx.zip --dsh-home ./fake   # 还原到假目录
node cli.js import --source codex --list         # 列出 Codex 会话
```

## 开源协议

本项目基于 **MIT** 协议发布，详情见 [LICENSE](LICENSE)。

## npm 下载量

<a href="https://www.npmjs.com/package/dsh-session-pack">
  <img src="docs/npm-downloads.svg" alt="dsh-session-pack npm 下载量趋势（近 30 天）" width="100%">
</a>

每日下载数据来自 npm 官方 downloads API，可运行 `node scripts/update-npm-downloads-chart.mjs` 重新生成。

## Star History

<a href="https://www.star-history.com/#elfaw775/dsh-session-pack&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=elfaw775/dsh-session-pack&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=elfaw775/dsh-session-pack&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=elfaw775/dsh-session-pack&type=date&legend=top-left" />
  </picture>
</a>

<div align="center">

---

**所有数据都在本机处理，不上传任何会话内容与凭据**

**MIT License · Made for DeepSeek Harness**

</div>

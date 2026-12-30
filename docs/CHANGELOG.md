# dsh-session-pack

DSH 插件：**把会话打包成 ZIP 方便上传，也能从 ZIP 还原会话与工作区**。

斜杠命令 `/pack` + 模型工具（`pack_sessions` / `restore_sessions` / `attach_session` / `attach_all_sessions` / `adapt_session_models` / `unarchive_sessions`），共用同一套实现。

## 与内置导出的关系

DSH 自带单会话导出：会话头部「Download session log」菜单项和 `/export` 命令，浏览器直接下载
`dsh-session-<id>.zip`（会话 + 子会话 + 附件）。**本插件补的是批量与还原**：

| 能力 | 内置 `/export` | 本插件 `/pack` |
| --- | --- | --- |
| 单会话打包 | ✅ 浏览器下载 | ✅ 写到磁盘（Finder 定位） |
| 多会话 / 整个工作区 / 全部会话 → 一个包 | ❌ | ✅ |
| 可读对话稿 `transcript.md` | ❌ | ✅ |
| 从 ZIP 还原会话 + 附件 | ❌ | ✅ |
| 模型可调用（工具） | ❌ | ✅ |

## 命令

```
/pack                     打包当前会话
/pack all                 打包全部会话（一个 ZIP）
/pack workspace           打包当前工作区的会话
/pack <会话id前缀>         打包指定会话
/pack list                列出已生成的压缩包
/pack peek <zip>          查看压缩包内容（只读）
/pack restore <zip>       从压缩包还原
/pack restore <zip> --dry-run     只看会写什么
/pack restore <zip> --overwrite   覆盖已存在的会话
/pack restore <zip> --target-root <目录>  按原 cwd 在目标根目录下拆分多个 workspace
/pack restore <zip> --target-cwd <目录>   全部会话归到同一个 workspace（旧模式）
/pack attach-all [<工作区路径>]            批量挂载未分组会话
/pack adapt-models [--dry-run]            把现有会话的模型路由适配到当前宿主
```

共用开关：`--raw`（额外放入解压后的 JSONL，约原件 4 倍体积）、`--no-media`（不含图片）。

打包完成后会在 Finder 中选中该 ZIP（`revealInFinder`，可关）。

## ZIP 结构

```
dsh-pack-<范围>-<时间戳>.zip
├── index.md / index.json                 # 总索引（含 token、附件、校验和、会话当前 modelSelection）
├── workspace.json                        # 工作区快照（按打包范围过滤；老包可缺）
├── <工作区slug>/<session-id>/
│   ├── transcript.md                     # 可读对话稿（思考过程、工具调用折叠）
│   ├── session.v4.jsonl.zstd             # 原始日志，逐字节无损
│   ├── session.v4.jsonl                  # 仅 --raw
│   └── meta.json                         # 模型、token、沙箱策略、附件清单
├── media/<sha256>.<ext>                  # 附件（内容寻址，可回填）
└── files/...                             # 内置导出写入的普通文件附件
```

## 还原

`/pack restore <zip>` 会把会话日志写回 `$DSH_HOME/sessions`：

- 目标路径按 **DSH JSONL 后端自己的算法**推导（`projectKey(cwd)` + `encodeSegment(id)`），
  不是猜的：`sessions/--Users-xxx-projects-foo--/session-<uuid>/session.vN.jsonl.zstd`。
  已用真实会话做过字节级往返验证（sha256 一致）。
- 附件按 sha256 回填到 `attachments/v1/objects/<前2位>/<hash>`，写入前逐个校验摘要。
- 已存在的会话默认**跳过**，加 `--overwrite` 才覆盖（不要在会话仍打开时覆盖它）。
- 包内含 `workspace.json` 时，DSH Host 通过官方 `workspaceRegistry` API 把它合并进当前工作区：
  - 已有同路径 workspace 保留本机标题和顺序；缺失的 workspace 按需创建。
  - 已有会话的归属 / 归档 / 置顶状态本机优先；包内状态只应用到本次新增的会话。
  - 合并只增不删，不修改无关 workspace，不删除会话。
- 跨机器导入建议使用 `targetRoot`：每个原 `cwd` 的最后一段目录名会成为目标根目录下的子目录，
  例如原 `/Users/x/projects/test` → `<targetRoot>\test`，并按该目录建立 workspace。
  - 没有 cwd 的会话保持未分组。
- 模型路由自动适配：Host 查询当前 DSH 可用的 provider/model 和目标默认模型；如果导入会话原来的
  `deepseek-official` 等路由在本机不可用（例如没有对应 API Key），自动追加一条 `model/selection`
  切换到目标宿主的默认模型。原路由可用时不改动会话。正在进行中的 live session 不会被改动。
  - targetRoot 下的目录名冲突时追加源路径短 hash。
  - 没有 `workspace.json` 的旧包仍按 session `cwd` 自动挂载。
- 兼容两种包：本插件生成的（有 `index.json`）、内置 `/export` 生成的（只有
  `session.vN.jsonl`，会重新压成 zstd）。

## 安装位置与卸载

已装进 desktop profile：

```
~/.dsh/profiles/desktop/node_modules/dsh-session-pack/    # 插件本体（index.js / engine.js / zip.js）
~/.dsh/profiles/desktop/cordis.patch.yml                  # 末尾追加了一条 insert 行
```

卸载：删掉上面目录，并从 `cordis.patch.yml` 删掉末尾的 `- insert: ... session-pack` 块，
重启桌面端即可。安装前的备份在 `cordis.patch.yml.bak-session-pack-<时间戳>`。

## 配置

在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 insert 行里加 `config`：

```yaml
- insert:
    - id: session-pack
      name: 'dsh-session-pack'
      config:
        outDir: ~/Downloads/dsh-session-pack
        includeMarkdown: true
        includeLog: true
        includeJsonl: false
        includeMedia: true
        revealInFinder: true
        createWorkspaceDirs: true
        compressionLevel: 6
```

## 依赖与限制

- **零外部依赖**：ZIP 读写是自带的纯 JS 实现（`zip.js`，用 `node:zlib` 的 raw DEFLATE +
  自算 CRC32），不再调用系统 `zip`/`unzip`/`ditto`，Windows 上同样可用。
  产出的包经 Info-ZIP `unzip -t` 校验通过，也能读外部工具生成的普通 ZIP（含 UTF-8 文件名）。
- 读取采用随机访问（只读需要的区间）；解压逐条流式写盘并边解边校验 CRC，
  不会把整个包读进内存。
- 打包峰值内存约等于「最大单个会话的解析结果」，在 2.4 万条记录的会话上实测约
  1.5 GB RSS；平时几百 KB～几 MB 的会话只有几十 MB。
- 暂不支持 ZIP64（单条 ≥ 4 GiB 或条目 > 65535）、加密、分卷，遇到会明确报错。
- 正在运行的会话是边写边追加的：读取时会容忍末尾半帧，但**最后几条事件可能不在包里**；
  需要严格完整时先等这一轮结束再打包。
- 还原只回写会话日志与附件；工作区状态通过 DSH 官方 `workspaceRegistry` API 合并，不直接改写
  `workspace.json`，也不动 `settings`、凭据；不认识的包内文件会忽略。
- 打包是只读操作，不会修改任何会话数据。

## 命令行自测（不经过 DSH）

`engine.js` 可独立运行，用来验证安装副本本身：

```bash
NODE=~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node
cd ~/.dsh/profiles/desktop/node_modules/dsh-session-pack

$NODE engine.js selftest <会话id> --out /tmp/try      # 打包指定会话
$NODE engine.js selftest --out /tmp/try --workspace sidebar   # 打包一个工作区
$NODE engine.js peek   /tmp/try/xxx.zip               # 看包内容
$NODE engine.js restore /tmp/try/xxx.zip --dsh-home /tmp/fake  # 还原到假目录
$NODE engine.js restore /tmp/try/xxx.zip --dsh-home /tmp/fake --overwrite --dry-run
```

## 已验证

- 纯 JS 写出的包：Info-ZIP `unzip -t` 全条目通过；
- 纯 JS 读取器：能读系统 `zip` 生成的包（含 UTF-8 文件名）；
- 往返：51 个会话 / 565 个附件包 → 还原 → 51 个 `.jsonl.zstd` 与原文件 **sha256 全部一致**；
- 还原兼容内置 `/export` 的包（只有 `session.vN.jsonl` 时重压为 zstd）；
- 冲突/演练/覆盖三条分支均有测试覆盖。

## 发布到 npm

包已做成可发布状态（`bin` 提供 `dsh-session-pack` CLI，`files` 只含运行所需文件）。
公开 registry 需要先登录一次：

```bash
export PATH=~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH
cd tools/dsh-session-pack
pnpm login --registry https://registry.npmjs.org/          # 或者用 token：
pnpm config set //registry.npmjs.org/:_authToken=npm_xxx
pnpm publish --registry https://registry.npmjs.org/ --no-git-checks --access public
```

发布后，任何装了 DSH 的机器上：

```bash
dsh plugin --profile desktop add dsh-session-pack     # 装进 profile
# 首次还需在 profile 的 cordis.patch.yml 里启用：
# - insert:
#     - id: session-pack
#       name: 'dsh-session-pack'
```

不发布也能用：`pnpm pack` 生成 `.tgz`，`dsh plugin add ./dsh-session-pack-1.0.0.tgz` 即可安装；
CLI 也可直接 `npx dsh-session-pack pack --all --out ~/Downloads/sessions`。

## GUI 按钮（1.1.0+）

插件带客户端半边 `client.js`，在侧边栏每个会话行的 `⋯` 菜单里加一行 **「导出会话 ZIP」**：

- 点击 → 客户端先向 Host 发 `HEAD /api/session.pack?sessionId=<id>` 预检；
- 预检通过 → 交给浏览器下载管理器取 `GET` 同一地址，直接下载 `dsh-session-<id>.zip`（不在 JS 里缓冲包体，与内置会话导出同一套路）；
- 失败 → 该行就地变红显示「导出失败：<原因>」，不弹窗。

Host 侧新增的路由注册在 `connection.fetch` 上，只在 Web / Desktop 部署存在；命令行部署只用 `/pack` 与工具。

样式没有 import `@deepseek-ai/dsh-client-ui-primitives`，而是抄了宿主 MenuItemButton 的尺寸与 `--dsw-alias-*` token（类名加 `dsp-` 前缀），所以宿主换主题时会跟着变。

> **注意**：新增或修改 `dsh.client` 之后必须重启一次桌面端——客户端 bundle 清单只在 Host 启动时扫描。

## 设置页「会话打包」tab（1.3.0+）

设置 → **插件** → **「会话打包」** tab，分导出与导入两段。

### 导出全部会话

一键把**所有**会话打成一个 ZIP：

- 在 **worker 线程**里执行，不阻塞 Host 主进程（126 个会话实测 15.8 s，ZIP 471 MB / 526 个条目）；
- 结果写到 `~/Downloads/dsh-session-pack/`（`outDir` 可配），并在 Finder 中选中该文件；
- 不走浏览器下载——全量包数百 MB，经 JS 缓冲不现实；
- 两个开关：包含图片附件（默认开）、包含解压 JSONL（体积约 4 倍，默认关）。

### 导入会话


设置 → **插件** → 多出一个 **「会话导入」** tab（注册在 `settings.plugins.tab`），两种导入方式：

1. **选择 ZIP 文件导入** —— 文件选择器读取本地 ZIP，作为二进制 `POST /api/session.unpack` 上传（上限受 Host 的 `maxRequestBodyBytes` 约束，默认 300 MB）；
2. **从路径导入** —— 直接填 Host 本机路径（`~/Downloads/dsh-session-xxx.zip`），以 JSON 提交，不经过上传，适合大包。

旁边有「覆盖已存在会话」开关，会同时作用于两种方式（上传走 `?overwrite=1`，路径走请求体字段）。

结果行会显示「还原 N 个 / 跳过 N 个 / 失败 N 个 / 附件 N 个」，并折叠展示每个会话的还原明细（含目标工作区）。失败原因就地红字显示。

还原后会话落在 `$DSH_HOME/sessions/<工作区slug>/<session-id>/`，附件按 sha256 回填；DSH 下次启动按会话的 `cwd` 归组到对应工作区。

### 自检

输入框敲 `/pack doctor` 会输出插件版本、connection 服务是否可用、两个路由是否注册、客户端 bundle 是否存在、会话数——排查"按钮没反应"先看这个。

## 排障（1.2.2+）

- Host 侧路由改成 `ctx.inject(['connection'], …)` 惰性注册：`apply()` 早于 connection 就绪时不再永久放弃。
- 客户端声明 `inject: ['slots', 'remote']`，导出失败时可以回退到 Host 的 `/pack` 命令（ZIP 落到本机 + Finder 选中）。
- 新工具 `pack_diagnostics`（模型可调用）与 `/pack doctor`（人工可调用）输出同一份诊断：connection 是否可用、两条路由是否注册、客户端 bundle 是否存在。
- 客户端错误文案会同时给出「下载路由 HTTP 状态」和「命令回退失败原因」，便于一次定位。

## 1.2.3

- 导入支持**已解压的目录**：`restore` 既接受 `.zip`，也接受解压后的包目录（目录直接就地读取，不再报 `EISDIR`）。
- `/pack doctor` 与 `pack_diagnostics` 的版本号改为从 `package.json` 读取，不再有硬编码常量漂移。
- 从导出件还原的字节级验证：ZIP 与解压目录两条路径产出完全相同的 `session.v4.jsonl.zstd`。

## 1.3.1 —— 跨机器导入

在另一台机器导入时，包里记录的是**原机器**的会话 `cwd`，本机往往既没有该目录、也无权创建，
旧版本会直接以 `EACCES ... mkdir` 失败并中断整次导入。现在：

- **工作区目录创建失败降级为警告**：会话日志照常写入（该会话暂不归组），其余会话继续导入；
- **新增「导入到本机工作区」**：填了就把会话头里的 `cwd` 改写到该目录（id、版本、事件都不变），
  会话直接归到本机工作区下；CLI 对应 `--target-cwd`；
- 改写头部需要重新编码 zstd：运行环境缺少 `zlib.zstdCompressSync` 时，自动退回**零依赖的
  Raw block 编码**（`zstd-store.js`，格式合法、只是不压缩）。

用法：设置 → 插件 → 会话打包 →「导入到本机工作区」填上本机目录（如 `~/projects/jingle`），
再选择 ZIP 导入即可。

## 1.3.2 —— 让版本差异一眼可见

- 新增 `GET /api/session.pack-info`，返回 Host 侧插件版本、可用路由、zstd 能力、输出目录；
- 设置页「会话打包」tab 顶部显示状态行：`插件 vX · 界面 vY · N 条路由 · zstd native`，
  版本不一致或路由不可用时标红并提示重启桌面端（此前界面完全看不出跑的是旧代码）；
- 权限类错误（`EACCES`/`EPERM`）附带可操作的提示：改用有写权限的目标工作区，或升级到 1.3.1+；
- `pack_diagnostics` 与 `/pack doctor` 会列出全部四条路由。

## 1.3.3 —— 修正会话日志分帧（重要）

DSH 的读取器要求**第一个 zstd 帧解压后正好是一行 header + 一个换行**
（`assertZstdHeaderFrame`）。1.3.2 及更早版本在改写 `cwd` 或从 `.jsonl` 还原时，
把整份日志压成了**一个帧**，于是 DSH 报：

```
corrupt Zstandard session log: first frame is not exactly one header line
```

修复：

- 新增 `encodeSessionLog()`：第一帧只放 header 行，其余事件按 64 KiB 分批成帧，与 DSH 自身的写入方式一致；
- 还原（含 `targetCwd` 改写）与 Raw-block 兜底编码都走这套分帧；
- 新增 `checkSessionLogFraming()`、`repairSessionLogs()`：
  - 设置页新增「修复会话日志」区块（检查 / 检查并修复）；
  - 命令 `/pack repair [--dry-run]`；
  - 路由 `POST /api/session.repair`；
  - CLI `dsh-session-pack repair [--dry-run]`。
  修复为原子替换，内容逐字节不变，只会重新分帧；已合规的会话不会被改动。

## 1.3.4 —— 导入时预填本机工作区

- `GET /api/session.pack-info` 增加 `defaultTargetCwd`：优先取 DSH 自己的默认工作区
  （`storages/workspace.json` 的 `global.defaultWorkspaceId` → `tables.workspaces[id].path`），
  取不到则退回用户主目录；
- 设置页导入段改为「☐ 导入到本机工作区」勾选 + 路径输入，**勾选后自动预填**该默认路径，可改；
  不勾则保持包内原路径（同机导入不会被误挪工作区）；
- 遗留问题对照：旧版本导入后 DSH 报 `first frame is not exactly one header line`，
  用「修复会话日志」区块或 `/pack repair` 修，或勾选工作区后重新导入并覆盖。

## 1.3.5 —— 状态行不再比版本号

之前状态行比对「插件版本 vs 界面版本」，但界面版本是 `client.js` 里的硬编码常量，
容易忘记同步，于是升级后会出现假的"版本不一致"红字（实际只是常量没跟上）。

现在状态行只报**功能事实**：

```
就绪 · 4 条路由 · zstd native · 输出 ~/Downloads/dsh-session-pack · Host v1.3.5
```

并新增「刷新界面」按钮（`location.reload()`）：插件更新后客户端没变时点一下即可，
**不需要重启应用**（只有 Host 侧代码变更才需要重启）。

## 1.3.6 —— 导入支持拖拽

设置页「导入会话」新增拖拽区：

- 把 `.zip` 拖进虚线框即可导入；`dragover` 时有高亮与「松开即可导入」提示；
- **Electron 里拖入的文件带原生路径**（`File.path`），因此直接走「按路径导入」，几百 MB 的包不必过一次浏览器内存，也不受 HTTP 请求体上限限制；拿不到路径时自动退回二进制上传；
- 拖到窗口其他位置会被拦住（`window` 上的 `dragover`/`drop` 兜底），否则桌面端会直接打开该文件把界面顶掉；
- 点击拖拽区等价于「选择 ZIP 文件」，键盘 Enter/Space 也可触发。

> 注意：换成新插件文件后必须重启桌面端——客户端 bundle 在 Host 启动时快照，刷新页面不会换成新代码（「刷新界面」按钮只解决页面级缓存）。

## 1.4.0 —— 从其它工具导入会话

新增 `sources/` 适配器 + `import` 子命令，把别家 agent 工具的会话转成 **DSH 可读**的
`session.v4.jsonl.zstd`。纯只读对方数据，不会修改它们的存储。

```bash
dsh-session-pack import --source openclaw --list            # 先看看有哪些会话
dsh-session-pack import --source openclaw --session 3d85d8d2 \
  --cwd ~/projects/jingle                                    # 转成 DSH 会话
dsh-session-pack import --source pi --list
dsh-session-pack import --source claude-code --session <id> --cwd <工作区>
```

支持的来源（本机实测）：

| 来源 | 容器 | 读取方式 |
| --- | --- | --- |
| `openclaw` | SQLite `transcript_events` + `session_windows` | `node:sqlite`（只读打开），无该模块时退回 `sqlite3` CLI |
| `pi` | `~/.pi/agent/sessions/<slug>/*.jsonl` | 明文 JSONL |
| `claude-code` | `~/.claude/projects/<encoded>/*.jsonl` | 明文 JSONL（也适用于 OpenClaw 的 `cc-config/projects`） |

转换规则与取舍：

- 只搬运**用户/助手文本 + 思考过程**，丢弃两边的工具调用与内部事件（语义不同，硬映射只会在
  DSH 里渲染成垃圾）；原文仍在打包产物里可查。
- 生成的事件只用 DSH 白名单内的类型（`session`/`permission/preset`/`sandbox/mode`/
  `approval/policy`/`turn/start`/`step/start`/`user/message`/`assistant/message`/
  `step/end`/`turn/end`），字段结构照抄真实 DSH 日志。
- 会话 id 统一成 `session-<原 id>`；`--cwd` 可指定归到哪个工作区（跨机器/跨工具时通常必须给）。
- **没有用户消息的会话默认跳过**（cron/系统推送类，构不成正常对话）。
- 输出仍是多帧 zstd，第一帧只放 header（DSH 的硬性要求）。

验证：本机从 OpenClaw 74 MB 库里转出 8 个会话，8/8 通过第一帧校验与 seq 连续性；
其中最大一个 888 条记录（58 用户 / 326 助手）。

## 1.4.1 —— 修正 turn/step 嵌套

DSH 读取导入的会话时报：

```
SessionFormatError: step/start does not match the open turn and next step
```

原因是同一轮里写第二个 `step/start` 之前没有先 `step/end`。已修正为严格闭合：

```
turn/start → step/start → user/message → assistant/message → step/end
           → step/start → assistant/message → step/end → … → turn/end
```

同时新增 `checkDshGrammar()`：写盘前自查 seq 连续、turn/step 编号连续、
`step/start` 不得嵌套、`turn/end` 前必须 `step/end`、轮次外只允许会话级元事件。
不过关直接报错、不写文件。

实测：3 条 OpenClaw 会话重新生成后 `第一帧=✅ 语法=✅`（例如 91 条记录：
3 turn/start ↔ 3 turn/end、26 step/start ↔ 26 step/end）。

## 1.5.0 —— 搬运工具调用

之前只搬文本与思考，工具调用被丢掉，导入后的会话里看不到任何 `tool/call`。现在按 DSH 的格式补齐：

- assistant 消息内容里追加 `tool-call` 块（`{type:'tool-call', id, name, arguments}`，arguments 序列化为 JSON 字符串）
- 每次调用再写一条 `tool/call` 事件（`{turn, step, callId, name, arguments}`）
- 对应的结果写 `tool/result` 事件，`sourceEventSeqs` 指向该 `tool/call` 的 seq
- 只认本步内出现过的调用；孤立的工具结果直接丢弃（无处归属）
- 各家块类型都已适配：`toolCall` / `tool_call` / `tool_use`，结果 `tool_result` / `toolResult`

实测：

| 来源 | 记录 | 工具调用/结果 | 校验 |
| --- | --- | --- | --- |
| OpenClaw（888 条消息） | 1,616 | 230 / 230 | 第一帧 ✅ 语法 ✅ |
| OpenClaw（小会话） | 125 | 17 / 17 | ✅ |
| Claude Code（含 tool_use） | 256 | 27 / 27 | ✅ |

## 1.6.0 —— 跨机器（Mac ↔ Windows）导入后可以直接发消息

**现象**：把会话包带到 Windows，能看历史，但发消息时报"找不到工作区"。
**原因**：会话头里的 `cwd` 是原机器的路径（如 `/Users/x/projects/foo`），Windows 上不存在
该目录，DSH 无法把它当作工作区续写。

修复（还原路径 + 插件，不必手工改包）：

- `restore` 新增 `fallbackCwd`：会话原工作区在本机不存在时，**自动改挂**到该工作区
  （只改会话头首行的 `cwd`，事件与记录数不变，日志仍按 DSH 要求重新分帧）
- 插件配置新增 `defaultWorkspace`（空 = 自动取 DSH 的默认工作区；
  解析顺序：`storages/workspace.json` 的 `defaultWorkspaceId` → `~/Documents/deepseek-harness/default-workspace`）
- 还原成功后**自动**调用 `workspaceRegistry.attachSession()`，把会话挂进工作区，
  导入即出现在侧边栏、无需重启
- 显式 `targetCwd`（设置页「导入到本机工作区」勾选）仍然优先级最高
- 没传 `fallbackCwd` 时保持原行为（不改挂，只告警），三种路径都有测试覆盖

## 1.7.0 —— Codex 双向

### Codex → DSH

```bash
dsh-session-pack import --source codex --list
dsh-session-pack import --source codex --session <uuid/前缀> --cwd <工作区>
```

读 `~/.codex/sessions/**/rollout-*.jsonl`（也可 `--root` 指定目录）：

- `session_meta` → 会话头（id / cwd / 时间）
- `response_item` 的 `message`（input_text/output_text）→ 用户/助手消息
- `reasoning.summary` → 思考过程
- `function_call` / `function_call_output` → `tool/call` / `tool/result`（按 call_id 配对）
- `event_msg` 与 `response_item` 重复，只有在没有任何 `response_item` 消息时才回退使用

### DSH → Codex

```bash
dsh-session-pack export --to codex --session <id/前缀>      # 写到 ~/.codex
dsh-session-pack export --to codex --all                     # 全部会话
dsh-session-pack export --to codex --session <id> --codex-home <目录>
```

产出 `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<时间>-<uuid>.jsonl`，
只写真人 `user/message`（runtime-context/skill-catalog 这类注入不写），
助手文本 / 思考 / 工具调用全部转成 `response_item`。

写完让 Codex 收录：

```bash
codex migrate-rollouts --apply
```

（Codex 0.178 起线程历史存 SQLite，rollout 需要迁移一次；旧版 Codex 直接读 rollout。）

### 验证（真实 Codex CLI 0.178.0）

- 我手写的 rollout → `codex migrate-rollouts`：`1 eligible, 0 failed`；
  `--apply` → `1 migrated`，`thread_history_1.sqlite` 记录到 `next_rollout_ordinal=3`
- DSH 会话 `export --to codex`（345 行）→ Codex 同样 `1 eligible` / `1 migrated`
- 再导回 DSH：863 条记录、113/113 工具调用，第一帧 + 语法校验通过

## 1.7.1 —— 对齐 Codex Desktop 0.178 的真实 rollout

拿用户本机 Codex Desktop 产生的真实会话（`rollout-2026-12-17T16-14-02-…jsonl`，47 行）比对后修正：

- **工具调用形态**：Codex 用 `custom_tool_call`（字段 `input`）/ `custom_tool_call_output`，
  不是 `function_call`。两种都要支持，现在都认。
- **注入过滤**：Codex 把 `<environment_context>`、`<user_instructions>` 也写成 `role: user` 的
  `response_item`，这些不是对话（否则标题会变成 environment_context）。现在按前缀跳过。
- **session_meta 补字段**：`session_id`、`runtime_workspace_roots`（Codex 0.178 会读）；
  原有 `id` 保留。
- 其余记录类型（`world_state`、`token_usage_record`、`event_msg` 的 task_*/token_count、
  `additional_tools`、`configuration_update`）与消息无关，忽略。

实测：真实会话（1 用户 / 6 助手 / 4 工具）→ DSH 33 条记录、语法通过、4/4 工具对；
DSH 会话 → Codex（1857 行）→ `codex migrate-rollouts` `1 eligible` + `--apply` `1 migrated`。

## 1.7.2 —— 补上 Codex Desktop 的时间线项

Codex Desktop 0.178 的对话界面不直接读 `response_item`，而是读
`event_msg` 的 `item_completed`（`UserMessage` / `AgentMessage` / `CommandExecution`）。
1.7.1 只写了 `response_item`，所以迁移后只剩用户消息、助手回复和工具调用全丢。

现在 `export --to codex` 同时写：

- `UserMessage`：`{type:UserMessage, id, client_id, content:[{type:'text', text, text_elements:[]}]}`
- `AgentMessage`：`{type:AgentMessage, id:'msg_…', content:[{type:'Text', text}], phase:'final_answer'}`
  （**phase 必须是 `final_answer` 或 `commentary`**，写 `final` 会被迁移丢弃）
- `CommandExecution`：`{type:CommandExecution, id:'exec-…', command:[…], cwd:'file://…',
  parsed_cmd:[…], source:'unified_exec_startup', status, aggregated_output, exit_code}`
  由 DSH 的 `tool/call` + `tool/result` 配对生成

并把 `turn_context` 补上 `turn_id` / `root_turn_id`。

实测（Codex 0.178 的 `migrate-rollouts --apply`）：

```
item 类型: [('agentMessage', 191), ('commandExecution', 616), ('userMessage', 38)]
```

注意：迁移要求线程空闲（`except busy: already has an active writer`），Codex 桌面端
开着该线程时需先退出再迁移。

## 1.7.3 —— 轮次（task_started / task_complete）

Codex Desktop 的 `thread_turns` 来自 `event_msg` 的 `task_started` / `task_complete`，
1.7.2 缺这两个事件，迁移后 items 有了但 turns=0。现在 `export --to codex` 每轮补：

- `task_started`：`{turn_attribution:{turn_id, turn_trigger:'composer', …}, turn_id, root_turn_id, started_at, model_context_window:258400, collaboration_mode_kind:'default'}`
- `task_complete`：`{root_turn_id, turn_id, last_agent_message, started_at, completed_at, duration_ms, time_to_first_token_ms}`

实测 `migrate-rollouts --apply`：`agentMessage 198 / commandExecution 635 / userMessage 39`，
`thread_turns 39`，`history_mode: paginated`。

## 1.8.0 —— Codex 插件（MCP + skill）

Codex 没有 DSH 那种「前端 slot」扩展 API，所以本插件以 **Codex 插件**形式发布：
`.codex-plugin/plugin.json` + `.mcp.json`（MCP server）+ `skills/`。

仓库自带一个本地 marketplace（`.agents/plugins/marketplace.json`），安装：

```bash
codex plugin marketplace add elfaw775/dsh-session-pack        # 或用本地路径
codex plugin add dsh-session-pack@dsh-session-pack
# 重启 Codex 桌面端
```

装好后 Codex 会看到 MCP server `dsh_session_pack` 的 5 个工具：

| 工具 | 作用 |
| --- | --- |
| `list_dsh_sessions` | 列出 DSH 会话（id / 标题 / 工作区 / 消息数） |
| `list_codex_sessions` | 列出 Codex rollout 会话 |
| `export_dsh_session_to_codex` | DSH 会话 → Codex 线程：写 rollout、补 `state_5.sqlite` 的 threads 行、跑 `codex migrate-rollouts --apply` |
| `import_codex_session_to_dsh` | Codex 会话 → DSH：转事件、写 DSH 日志、挂到工作区（带备份） |
| `pack_dsh_sessions` | 打包一个或全部 DSH 会话为 ZIP |

在 Codex 对话里直接说「把这条 DSH 会话导出到 Codex」「把 Codex 的某某会话导进 DSH」「打包所有 DSH 会话」
即可（由 skill 引导调用）。没有设置页/按钮——Codex 不提供这种 UI 扩展点。

## 1.9.0 —— Codex 端支持 ZIP 导入

新增 MCP 工具 `import_dsh_zip_to_codex`：把 `dsh-session-pack` 打出来的 ZIP（或本插件
`restore` 接受的包）直接导入 Codex——每个 `session.v4.jsonl.zstd` / `.jsonl` 转成一个
Codex 线程（rollout + `state_5.sqlite` threads 行 + `codex migrate-rollouts --apply`）。

- 参数：`zipPath`（必填）、`replace`（默认 false：同 id 线程已存在则跳过）、`cwd`（原工作区在本机不存在时的落点，默认家目录）
- 返回：`imported[]`（codexSessionId、title、rolloutPath）、`skipped[]`、`failed[]`、`migrated`、`summaries`（每线程的 item/turn 统计）

在 Codex 里直接说「把这个 ZIP 导入 Codex：/Users/…/dsh-pack-all-….zip」即可。

ZIP 里没有真人用户消息的会话会被跳过（导入后不会有可显示的轮次），原因写在 `skipped[]` 里。

## 1.10.0 —— 导入时自动创建默认工作区

之前导入只会把会话挂到**已存在**的工作区，目标目录不存在时挂不上（要手工先建工作区）。现在：

- DSH 插件：`/pack attach <id>`、`attach_session`、还原/导入后自动挂载时，目标 cwd 没有对应工作区
  就 `mkdir` + 调 DSH 官方 `workspaceRegistry.create(path, title)` 新建（返回 `createdWorkspace: true`）
- 配置里的 `defaultWorkspace`（cordis.patch.yml 的 `session-pack` config）就是跨机器导入的默认落点；
  设置页勾选「导入到本机工作区」填的目录同样会按需自动新建
- Codex 插件新增 `set_default_workspace`：存到 `~/.codex/dsh-session-pack.json`（或环境变量
  `DSH_DEFAULT_WORKSPACE`），之后：
  - `import_dsh_zip_to_codex` 和 `import_codex_session_to_dsh` 不传 `cwd` 时都落到这个默认工作区
  - DSH 那边的工作区记录与目录会自动创建
- 显式 `cwd` 参数仍然优先

实测：`set_default_workspace('/tmp/mcp-default-ws')` 自动生成 DSH 工作区；随后从 Codex 导入的 DSH 会话、
ZIP 导入的 Codex 线程 cwd 都落在该目录。

## 1.11.0 —— 批量挂载已有会话（修 Windows 未分组）

现象：从 ZIP 还原 150 个会话后，侧边栏仍在「未分组」，并报
`挂载工作区失败：找不到与会话 cwd 匹配的工作区`。

原因：
1. 还原后自动挂载需要 DSH 的 `workspaceRegistry`；**1.10.0 之前**的插件不会自动新建工作区
   （或者 Windows 上 DSH 进程仍在跑更新前的代码，需重启才加载新 Host 代码）。
2. 还原提示里那句「DSH 会在下次启动时按其 cwd 自动归组」是错的——DSH 的侧边栏只读
   `workspace.json` 里各工作区的 `sessionIds`，不会自动扫描归组。

修复：
- 工作区匹配改成 Windows 大小写不敏感，并优先用 `registry.resolveByPath` 规范化后再匹配
- 新增 `/pack attach-all <工作区路径>` 命令和 `attach_all_sessions` 工具：把 cwd 等于该路径的
  所有会话批量挂进工作区（不存在则新建），幂等、带 dryRun
- 去掉误导性提示，改为「若仍显示未分组，用 /pack attach-all <工作区路径> 批量挂载」

Windows 上的补救步骤：升级到 1.11.0 → **重启 DSH 桌面端** → 执行
`/pack attach-all D:\你的目录\DSH` → 刷新页面。

## 1.12.0 —— workspace.json 快照、目标根目录与工作区合并

### 打包带上 workspace 状态

- ZIP 根目录新增 `workspace.json`，包含 DSH workspace registry 的 `unit / global / tables`。
- `all` 范围保留所有 workspace（包括空 workspace）；`session` / `workspace` 范围只保留包含所选
  会话的 workspace，并把 `sessionIds`、`archivedSessionIds`、`pinnedSessionIds` 过滤到实际打进包的会话。
- 不复制 `pendingMutation` 这类瞬时状态。旧包没有该文件时完全沿用旧行为。
- `pack_sessions` 的返回值增加 `workspaceSnapshot` / `workspaceCount`；设置页的导入提示也已更新。

### targetRoot：按原 workspace 拆分恢复

设置页、`restore_sessions`、`/pack restore` 与 CLI 都新增 `targetRoot`：

```text
targetRoot = D:\work\imported
/src/projects/sidebar     → D:\work\imported\sidebar
/src/projects/lc/test     → D:\work\imported\test
```

- 映射取原 cwd/workspace 路径的最后一段目录名；同一批次内大小写不敏感重名时，为冲突项追加源路径短 hash。
- 每个会话的 header `cwd` 会改写为新目录，日志移动到对应的 `projectKey(newCwd)` 目录。
- 无 cwd 的会话不改写、不建立 workspace，保持未分组。
- 目标根目录下的 workspace 通过 `workspaceRegistry.create()` 创建；已有同路径 workspace 复用。
- CLI 的独立 `restore` 没有 DSH Host，仍只写会话日志；workspace.json 合并需在 DSH 的插件/工具中执行。

### 恢复时合并，而不是覆盖 workspace.json

- Host 读取包内 `workspace.json` 后，按映射后的 workspace 路径查找本机记录；不按包里的 UUID 直接覆盖。
- 已有 workspace：保留本机标题、位置和已有成员。
- 缺失 workspace：按包内 `title` 创建（无标题时使用目录名）；新 workspace 追加到本机顺序末尾。
- 新会话：按包内成员关系挂载，并按包内状态恢复归档/置顶。
- 本机已有的会话：归属、归档、置顶全部本机优先；只有本次 `overwrite` 且 cwd 被改写的会话才重新对账成员关系。
- 包内有快照时，不在任何源 workspace 的新会话不会因为 cwd 被自动挂回去；没有快照的旧包继续按 cwd 自动挂载。
- 不删除本机 workspace、不删除成员、不修改 `defaultWorkspaceId`。
- 设置页增加「按原 workspace 拆分到目标根目录」选项，与旧的「导入到单个本机工作区」互斥。

### 批量取消归档

新增模型工具 `unarchive_sessions({ sessionIds, dryRun? })`，通过官方
`workspaceRegistry.unarchiveSession()` 批量恢复归档状态；不存在的归档 ID 会被跳过。
这是独立的显式操作，普通导入/恢复不会默认取消本机已有会话的归档。

另外 `/pack attach-all` / `attach_all_sessions` 现在支持不传工作区路径：省略路径时按每个
会话的 `cwd` 扫描全部未挂载会话（`cwd` 为空或无匹配的会话会被跳过）。
`pack_diagnostics` 也支持传 `sessionId`，对比 live Session header、持久化 header 和工作区成员：

```text
pack_diagnostics({ "sessionId": "..." })
```

### 测试

已用假 DSH home 验证：

- 全量/单会话打包的 workspace 快照过滤与空 workspace 保留；
- targetRoot 映射、无 cwd 保持、重复恢复的跳过/覆盖分支；
- mock registry 下的路径匹配、标题/顺序保留、新 workspace 追加、会话追加顺序、归档/置顶只作用于新增会话。

## 1.13.0 —— 导入时自动适配模型路由

### 问题

导入的会话可能记录着 `deepseek-official` 等 provider，而目标机器的 DSH 只有
`deepseek-account` 登录态，没有 `DEEPSEEK_API_KEY`。以前需要用户在每条会话里手动切换模型。

### 自动适配

Host 在恢复会话日志后、接入侧栏前，先识别：

- 当前宿主 `ctx.llm.listProviders()` + `listModels()` 实际提供的 provider/model；
- 当前宿主 `agentDefaultModel.currentSelection()` 的默认模型；
- 每个导入会话自己的有效模型路由（按 DSH 的 `modelSelection` 投影规则：`model/selection`
  的 pending 优先，其次最后一条 `request/header`）。

选择顺序：

1. 原 provider/model 在本机可用 → 保持不动；
2. 当前宿主默认模型可用 → 切到目标默认；
3. 其他可用 provider 也提供原模型 ID → 保留模型 ID，换 provider；
4. 任一可用 provider 的第一个模型；
5. 都不可用 → 保持原路由并给出警告。

通过给会话补充一条 `model/selection` 实现切换，不修改历史 `request/header`，也不修改全局
默认模型。新会话/冷会话直接追加日志事件；空闲的 live session 走
`Agent.model.select()` 官方 API；正在运行的 live session 跳过，避免干扰正在进行的任务。

打包件中的 `index.json` / `meta.json` 为每个会话多记录一个 `modelSelection`（源会话的有效路由），
用于诊断；**不会打包凭据或 API Key**。CLI 的独立 `restore` 没有 Host 的模型目录，因此不执行模型适配；
在 DSH 内通过设置页、`/pack restore`、`restore_sessions` 或工具恢复时会自动执行。

### 修复已有会话

新增工具 `adapt_session_models({ sessionIds?, dryRun? })` 和 `/pack adapt-models [--dry-run]`：
扫描现有会话，把本机不可用的模型路由自动切到当前宿主默认模型。不改已经可用的路由，已适配的
会话重复执行是幂等的。

### 验证

- mock Host 下验证 provider/model 探测、目标默认回退、同名模型换路由、无可用模型、live/running 分支；
- 在真实 DSH Host 下探测到 `deepseek-official` 模型列表为空、`deepseek-account` 提供
  `deepseek-flash` / `deepseek-v4-pro`，并成功批量适配 134 个使用不可用官方路由的旧会话；
- 适配后扫描为 0 个待适配、0 个失败、0 个未解决。

## 1.14.0 —— ChatGPT raw conversation JSON 导入与 DSH 0.3 兼容

### ChatGPT raw JSON → DSH

`import --source chatgpt` 新增读取 ChatGPT raw conversation JSON：

- 支持单个 raw conversation 对象（`conversation_id` / `mapping` / `current_node`）以及官方
  `conversations.json` 数组。
- 沿 `current_node` → root 的活动分支导入；默认丢弃其他分支。
- 保留 user / assistant 文本、`thoughts` 中的思考摘要，以及 `code` 工具调用和
  `execution_output` / `code` 工具输出。工具调用与输出通过 `metadata.work_activity` 的
  item id 配对（包括空输出和挂在先前调用链上的输出），失败时回退到父节点/最近调用。
- `multimodal_text` 的图片和消息 `metadata.attachments` 在 JSON 中只有文件引用时，写成
  `[图片：文件名]` / `[附件：文件名]` 占位。附件二进制与 ChatGPT 已截断的工具输出没有
  存在 JSON 里，无法补回。
- 保留原标题（按 DSH 标题字节上限截断），作为用户标题事件写入并在之后固定；会话 ID 使用
  conversation id。

```bash
dsh-session-pack import --source chatgpt --file chatgpt-raw.json --list
dsh-session-pack import --source chatgpt --file chatgpt-raw.json --cwd <目标工作区>
dsh-session-pack import --source chatgpt --root <JSON目录> --list
```

CLI 的 `--file` 支持单个文件，`--root` 可以是文件或递归扫描 `.json` 的目录。

### DSH 0.3 Host 兼容

- Host 端 `@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools` 改为优先普通 ESM 解析，
  失败时从 `DSH_INSTALL_DIR`、进程入口或 `process.resourcesPath` 向上寻找 DSH Host 的
  `node_modules/@deepseek-ai/*`。修复 DSH 0.3.0-rc.4 下插件无法激活、模型工具不显示的问题。

### 导入后侧栏即时可见

以前 CLI `import` 只写 DSH 日志，宿主工具 `attach_session` 只调用工作区的
`attachSession()`，都不会通知 DSH 0.3 正在运行的客户端。会话已经写盘并且
`sessionController.list()` 能查到它，但侧栏仍要等一次重新连接/重启才会看到。

现在补上了完整的 Host 收尾：

- `restore_sessions`、设置页/HTTP 导入、`/pack restore` 在写盘、合并工作区之后，
  通过 `sessionController.list()` 取得会话 summary，并发出 DSH Session Controller
  自己使用的 `api-session/added` 事件，让已连接客户端 upsert 侧栏行。
- `attach_session`、`/pack attach`、`attach_all_sessions` 挂载后同样通知客户端，
  不再需要用户手动刷新。
- CLI `import` 写完后把会话 id 原子地放进
  `$DSH_HOME/storages/session-pack/inbox/`。Host 插件轮询该目录，先按 cwd 挂载
  工作区，再发出同一份 summary 通知。DSH 没运行时会留在队列里，下次启动处理；
  旧版 DSH 没有 `sessionController.list` 时安静跳过。
- 这个修复不需要 `agents.resume()`，也不会为了显示会话而把大日志常驻为 live agent，
  更不会发送任何 prompt。

### 验证

- 用真实 ChatGPT raw JSON（`整理并转为PDF`，226 个 mapping 节点）验证：
  120 条规范化消息（28 user / 59 assistant / 33 tool），35 个工具调用，33 个工具输出全部配对；
  生成 334 条 DSH v4 事件并通过 DSH 0.3 的 `validateSessionLog` 与 `checkDshGrammar`；
  Codex rollout 346 条，迁移后 28 轮 / 99 个 thread items。
- 用 mock Host / 临时 DSH home 验证会话公告、缺失 id、旧版降级、CLI inbox 的导入挂载、
  原子请求、重复 id、损坏请求隔离与处理后清理。

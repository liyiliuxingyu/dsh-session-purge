# dsh-session-purge 设计说明

> 一句话：给 DSH Web UI 加一个「右键 → 永久删除会话」，把会话日志从磁盘真正抹掉；对本次运行中已经加载进内存的会话，改为在下次启动时、任何会话被恢复之前完成删除。

## 0. 先说明一个理解

原始需求写作「邮件能永久删除对话」。结合 DSH 的会话列表交互与同音词，本设计按 **「右键」** 实现；如果你确实指 **「通过邮件远程触发删除」**，请直接看第 11 节的邮件扩展设计——核心删除引擎可以复用，但触发通道与安全模型完全不同。

## 1. 背景与约束（来自对 0.2.2-rc.5 安装包的核对）

| 事实 | 位置 / 结论 |
|---|---|
| DSH 没有会话删除入口 | 客户端 sidebar / workspace 源码中没有 delete 相关菜单；`dsh-session-persistence` 只暴露 create/open/stat/list/flush，没有 remove |
| 会话日志是每会话一份 JSONL | `~/.dsh/sessions/<project>/<sessionId>/session.vN.jsonl.zstd`，同目录还有 POSIX 的 `session.lock` |
| 持久化快照能给出真实路径 | `sessionPersistence.stat(id).location = { kind: 'jsonl', path }` |
| 会话查询索引会自动对账 | SQLite provider 在 search/list 时对比 `persistence.list()`，文件消失后对应行会被删除，无需直接改库 |
| **内存中的会话无法被第三方插件销毁** | `ctx.agents.get(id)` 只返回裸 Agent；只有 `AgentHandle.dispose()` 能停止 Agent，而 handle 由 session controller 持有并丢弃，Agent 生命周期实际到进程退出 |
| 打开过的会话在本次运行中一直是 live | 因此删除「本进程 live」的会话必须延后到重启；强行删除日志会让写句柄继续向已删除的 inode 追加，属于数据损坏 |
| 附件是内容寻址、可共享的 | 删除会话不应当直接删附件，否则可能破坏其他会话的图片/文件卡片 |

由此得到两个硬性设计决策：

1. **冷会话立即删**，删除对象是该会话目录中的日志代际文件与锁文件，而不是数据库行。
2. **热会话排队**，由 Host 插件在下次启动时、浏览器恢复标签页之前清理。插件 `apply()` 在 profile 组合阶段执行，早于 Web 客户端连接，是唯一安全的窗口。

## 2. 目标与非目标

**目标**

- 右键即可发起，确认成本与破坏性匹配（输入标题 / `DELETE`，可级联子会话）。
- 删除是幂等的、可审计的、失败可解释的。
- 不改 DSH 自带包；以独立组合包安装，可一条命令卸载。
- 对「已打开、无法删除」的会话给出准确解释与可执行的下一步。

**非目标**

- 不实现回收站 / 撤销（永久删除就是永久）。
- 不删除附件对象（后续可做引用计数 GC）。
- 不做跨进程写锁（单桌面实例假设）。
- 不改变会话格式、不直接操作 SQLite。

## 3. 交互设计

入口两处，都是危险色、带分隔线，排在菜单末尾：

- 会话行右键（context menu target = `session`）
- 会话标题「更多操作」（target = `sessionHeader`）

确认弹窗（Modal，`tone: warning`）：

~~~text
永久删除会话
将彻底删除会话「<标题>」（<sessionId>）。
会话日志与运行记录会从磁盘移除，此操作无法撤销。附件对象默认保留。
[ ] 同时删除它的全部子会话（子代理）
输入 <标题 或 DELETE> 以确认
[ 取消 ]  [ 永久删除 ]
~~~

状态机：

~~~text
confirm ── submit ──► running ── 200 ──► done
   ▲                    │
   │                    ├─ 409 session/live ──► live ── queue ──► queued
   │                    └─ 其它错误 ─────────► error ── retry ──► confirm
   └──────────────────── 取消 / 关闭（busy 时禁用）
~~~

- `done` 后客户端调用 `sessions.refresh()`，会话从列表消失；若有标签页仍打开，提示用户关闭（正常情况下 live 守卫会先挡住）。
- 队列成功即 202，弹窗说明「重启后彻底删除」。
- 所有文案走 `ctx.locale`（zh/en），命名空间 `session-purge`。

## 4. 架构

~~~text
浏览器                                     Host (同一进程)
┌──────────────────────────┐   POST      ┌──────────────────────────────┐
│ contextMenus (session,    │  /api/      │ PurgeService                 │
│ sessionHeader)            │  session.   │  ├─ plan()   列语料+血缘     │
│   └─ PurgeController      │  purge      │  ├─ execute() 预检→删除      │
│        └─ shell.overlay   │ ──────────► │  ├─ queue     (live 会话)    │
│            Modal 确认     │ ◄────────── │  └─ audit()                  │
└──────────────────────────┘   JSON      └──────────────┬───────────────┘
                                                        │ stat().location
                                                        ▼
                                        ~/.dsh/sessions/.../session.vN.jsonl.zstd
~~~

Host 只挂一个插件行，浏览器半由 `package.json` 的 `dsh.client` 声明自动进入 boot graph。没有后台轮询、没有定时器；启动清理只在 `apply()` 执行一次。

## 5. API 契约

`POST /api/session.purge`（认证、Origin、浏览器会话检查由 `connection.fetch` 承担，与内置导出路由一致）

请求：

~~~json
{
  "sessionId": "…",
  "confirm": "purge",
  "includeDescendants": true,
  "queueOnly": false
}
~~~

响应：

| 状态 | body | 含义 |
|---|---|---|
| 200 | `{ ok, purged[], skipped[], attachments: "kept" }` | 冷会话已删除；`skipped` 是执行前已不存在的目标 |
| 202 | `{ ok, queued[], restartRequired: true }` | 已入队，等待下次启动 |
| 400 | `request/invalid` / `request/unconfirmed` | 缺字段、非法 id、缺确认令牌 |
| 404 | `session/not-found` | 会话不存在 |
| 409 | `session/live` + `live[]` + `canQueue: true` | 本进程 live，不能立即删 |
| 413 | `cascade/too-large` | 级联超过 `maxTargets` |
| 422 | `backend/unsupported` / `artifact/unsafe` | 后端无 per-session 产物，或路径不像会话日志 |
| 423 | `artifact/busy` | 文件仍被句柄占用（Windows） |
| 500 | `purge/partial` + `purged[]/failed[]`，或 `internal` | 部分失败；失败项保留可重试 |

`confirm: "purge"` 仅用于防止误调用，不构成身份认证；认证完全依赖 Host 路由层。

## 6. 删除算法

~~~text
plan(sessionId, includeDescendants):
  1. 若 isLive(root) 且 stat 失败（尚未物化）→ 只返回 [root]，标记 live
  2. 否则 stat(root)；不存在 → 404
  3. listSessions() 建 parentSession → children 映射，BFS 得到 targets（默认仅 root）
  4. targets 中任一 isLive → 409（不删任何东西）

execute(targets):
  1. 预检全部：stat(id) → location 必须 kind=jsonl；assertArtifactPath
     （绝对路径 + basename 匹配 session[.vN].jsonl[.zstd]）
  2. 再次检查每个 id 非 live（缩小 plan→delete 的竞态窗口）
  3. 逐会话：readdir(会话目录) → 只删匹配的日志代际与 session.lock
     → rmdir（ENOTEMPTY 表示还有别的东西，保留目录）
  4. 任一文件失败 → 收集 failed，写入审计，返回 purge/partial
~~~

为什么删整个目录内容而不是单个文件：迁移可能留下 `session.v3.jsonl.zstd` 等旧代际；只删当前代际会留下可恢复的旧副本，"永久"就不成立。

为什么按白名单删：路径来自后端快照，但仍做绝对路径 + 文件名双重校验，避免任何伪造 location 导致任意文件删除。

## 7. 队列与启动清理

`~/.dsh/session-purge-pending.json`：

~~~json
{ "version": 1, "items": [ { "id": "…", "includeDescendants": true, "requestedAt": "…" } ] }
~~~

- 写入使用「临时文件 + rename」原子替换；损坏文件改名为 `.corrupt-<ts>` 而不是直接丢弃。
- 启动时 `apply()` 立即 `drainPending()`：重新 plan（此时会话应当都是冷的），成功或已不存在则出队，仍 live 或失败则保留待下次。
- 队列与审计日志都放在 DSH home，随卸载脚本一起由用户决定是否清理。

## 8. 安全与隐私

- **认证**：路由复用 Host connection 的浏览器会话与 Origin 校验；远端未授权请求在到达插件前已被拒绝。
- **越权面**：没有新增模型工具，Agent 无法调用删除；只有人类点击菜单才会发请求。
- **确认**：服务端只校验固定令牌与 id 格式；标题确认是 UX 层防误触，不把标题当作授权凭据（避免信任客户端渲染值）。
- **审计**：`session-purge-audit.jsonl` 记录时间、动作、会话 id、结果；不记录标题、消息正文、文件路径。
- **隐私**：删除后 SQLite 索引行会在下一次查询对账时消失；WAL 中的旧页可能短期残留，属于 SQLite 正常语义，不是本插件能承诺的"磁盘擦除"。

## 9. 失败模式

| 场景 | 行为 |
|---|---|
| Windows 上文件被占用 | 423，队列/重试；不会删一半后静默成功 |
| 会话在 plan 之后被打开 | execute 的二次检查返回 409，未删任何文件 |
| 级联过程中某个子会话 stat 失败 | 预检失败 = 整体不删（除执行前已消失的） |
| 队列文件损坏 | 隔离为 .corrupt-*，不阻塞启动 |
| 启动清理时仍有 live 会话 | 该条保留，下次再试；审计记录 drain |
| 删除后客户端列表未刷新 | 客户端 `refresh()`，失败则用户下次刷新页面即可 |

## 10. 测试

已实现并跑通：

- `test/purge.test.mjs`（8 个）：请求校验、级联规划与上限、路径白名单、目录清理与保留无关文件、路由 200/409/202/404/422、审计写入、启动队列清理。
- `test/client.test.mjs`（1 个）：模块在伪 `__ModuleLoader__` 下加载、两个菜单目标注册、danger 标记、弹窗注入与标题解析。

命令见 README。端到端验收需要重启桌面应用（安装后）：

1. 新建一个会话并发一条消息，关闭标签页后重启，右键删除 → 目录消失、列表消失。
2. 打开一个会话，右键删除 → 弹窗提示 live，加入队列；重启 → 目录消失。
3. 删除含子代理的父会话并勾选级联 → 父子会话都消失。
4. 只读/沙箱 profile 下删除 → 423 或 500，会话仍在，可重试。

## 11. 演进

1. **后端 remove seam**：给 `SessionPersistence` 增加 `remove(id)`，由各后端实现锁与删除；插件改为能力探测，不再依赖 `location` 细节。
2. **附件 GC**：扫描所有会话事件中的附件引用，删除无引用的 blob；需要与导出/引用服务共享索引。
3. **事件通知**：删除成功后由 Host 广播 `session/purged`，客户端无需 refresh 也能关掉对应标签页。
4. **邮件触发（仅当原始需求确实是邮件）**：把删除引擎挂到一个独立 Host 插件——IMAP IDLE 轮询专用邮箱，只接受来自 allowlist 的 PGP/HMAC 签名命令（`PURGE <sessionId>`），带一次性 nonce、速率限制与二次确认回复；**不要**用明文邮件正文直接触发删除。邮件可伪造、可重放、邮箱可被盗，等于把「永久删除全部对话」暴露给任何能发信的人；若必须做，签名密钥应放 DSH credentials，而不是配置文件，并且默认只允许删除队列而不是立即删除。

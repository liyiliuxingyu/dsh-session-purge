# dsh-session-purge 设计说明

> 一句话：给 DSH Web UI 加一个「右键 → 永久删除会话」，通过 DSH 官方持久化删除预留把会话日志从磁盘真正抹掉；对本次运行中已经加载进内存的会话，改为在下次启动时清理。

## 1. 背景与约束（基于 DSH 0.4.0-alpha.1）

| 事实 | 位置 / 结论 |
|---|---|
| 持久化层已有删除能力 | `SessionPersistence.capabilities().delete` 报告后端能否删除；`reserveDeletion(id)` 返回 `SessionDeletionReservation` |
| 预留就是写锁 | `reserveDeletion` 不等待：本进程有写者或其他进程持有 `session.lock` 时抛出 `SessionAlreadyOwnedError`；后端不支持时抛出 `SESSION_DELETE_UNSUPPORTED` |
| 删除是原子入口 | `reservation.delete()` 把会话目录改名为 residue 并释放锁，再递归删除；`stat` 之后返回 `undefined`，`list` 不再包含该 id |
| JSONL 支持，SQLite 不支持 | 默认 JSONL 的 `capabilities().delete` 为 `true`；SQLite 返回 `false`，因为 fork 共享父会话 segment |
| 会话查询带 live 标记 | `sessionQuery.listSessions()` 返回 `SessionRecord[]`：`header`、`live`、`persisted`；`header.parentSession` 用于级联 |
| Web UI 仍无删除入口 | 0.4.0-alpha.1 的 Session 菜单只有 pin / rename / fork / archive 等；没有可调用的 delete Remote |
| 没有公开的 live 销毁接口 | 第三方插件无法安全 dispose 某个 live Agent；绕过它去删句柄底下的文件会损坏数据 |
| 认证路由未变 | `connection.fetch.register({ path, methods, requestBody, fetch })` 仍由 Host connection 的认证与 Origin 校验保护 |
| 客户端模块表 | 只使用共享基座的 `react` / `react-dom`；不再加载 `dsh-client-store` 或 `dsh-client-ui-primitives`，弹窗改用本地组件 + host 主题 token |
| 自动恢复的竞争 | profile 启用了 `session-auto-resume` 时，有未完成 Turn 的会话可能在启动时被恢复；排队的删除若撞上 live 会保留到后续启动 |

由此得到两个硬性设计决策：

1. **冷会话立即删**：调用后端 `reserveDeletion()`，不直接删除日志文件、不碰 SQLite。
2. **热会话排队**：`apply()` 时读取 `~/.dsh/session-purge-pending.json` 并调用 `drainPending()`，赶在浏览器连接和常规会话恢复之前清理。

## 2. 目标与非目标

**目标**

- 右键即可发起，确认成本与破坏性匹配（输入标题 / `DELETE`，可级联子会话）。
- 删除是幂等的、可审计的、失败可解释的，并且不绕过 DSH 的锁与后端。
- 不改 DSH 自带包；以独立组合包安装，可一条命令卸载。
- 对「已打开、无法删除」的会话给出准确解释与可执行的下一步。

**非目标**

- 不实现回收站 / 撤销（永久删除就是永久）。
- 不删除附件对象（后续可做引用计数 GC）。
- 不接管 DSH 的索引、投影缓存或文件格式；这些由持久化后端与 session controller 自己维护。
- 不提供模型工具，也不提供跨进程删除编排。

## 3. 交互设计

入口两处，都是危险色、带分隔线，排在菜单末尾：

- 会话行右键（context menu target = `session`，value 为 `{ sessionId, displayTitle }`）
- 会话标题「更多操作」（target = `sessionHeader`，value 为 `{ sessionId }`；标题从 `sessions.list` 的 `displayTitle` 回退取得）

确认弹窗（`shell.overlay` slot，本地 Modal，`tone: warning`）：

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

- `done` 后客户端调用 `sessions.refresh()`，会话从列表消失；若有标签页仍打开，正常情况下 live 守卫会先挡住。
- 队列成功即 202，弹窗说明「重启后彻底删除」。
- 所有文案走 `ctx.locale`（zh/en），命名空间 `session-purge`。
- 本地弹窗复制 host `Modal` 的视觉 token：portal 到 `document.body`，`role="dialog" aria-modal="true"`，初始焦点使用 `data-modal-autofocus`，支持 Tab 环、Escape、遮罩点击与关闭后恢复焦点。
- 按钮、输入框与警告图标全部由本插件渲染，不 require 易变的 Harness Client 包。

## 4. 架构

~~~text
浏览器                                     Host (同一进程)
┌──────────────────────────┐   POST      ┌──────────────────────────────┐
│ contextMenus (session,    │  /api/      │ PurgeService                 │
│ sessionHeader)            │  session.   │  ├─ plan()   列语料+血缘+live │
│   └─ PurgeController      │  purge      │  ├─ execute() 预留→删除        │
│        └─ shell.overlay   │ ──────────► │  ├─ queue     (live 会话)      │
│            本地 Modal     │ ◄────────── │  └─ audit()                    │
└──────────────────────────┘   JSON      └──────────────┬───────────────┘
                                                        │ reserveDeletion / delete
                                                        ▼
                                   SessionPersistence (JSONL 默认) → 删除会话目录
~~~

Host 只挂一个插件行，浏览器半由 `package.json` 的 `dsh.client` 声明自动进入 boot graph。没有后台轮询、没有定时器；启动清理只在 `apply()` 执行一次。

## 5. API 契约

`POST /api/session.purge`（认证、Origin、浏览器会话检查由 `connection.fetch` 承担）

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
| 409 | `session/live` + `live[]` + `canQueue: true` | 本进程 live 或写者竞争，不能立即删 |
| 413 | `cascade/too-large` | 级联超过 `maxTargets` |
| 422 | `backend/unsupported` | 后端 `capabilities().delete` 不是 `true` |
| 500 | `purge/partial` + `purged[]/skipped[]/failed[]`，或 `internal` | 部分失败；失败项已释放预留，可重试 |

`confirm: "purge"` 仅用于防止误调用，不构成身份认证；认证完全依赖 Host 路由层。

## 6. 删除算法

~~~text
plan(sessionId, includeDescendants):
  1. sessionQuery.listSessions() → SessionRecord[]（header + live + persisted），失败则 500 query/failed
  2. 找根记录；找不到但 isLive(root) → 返回 [root] 并标记 live；否则 404
  3. 按 header.parentSession 做 BFS → targets（默认仅 root，超过 maxTargets 则 413）
  4. targets 中任一 record.live 或 isLive(id) → 409（尚未预留任何东西）

execute(targets):
  1. persistence.capabilities().delete !== true → 422 backend/unsupported
  2. 对每个 target：isLive → 409；stat(id) 为 undefined → skipped；否则加入 prepared
  3. 对 prepared 逐个 reserveDeletion(id)：
       SessionAlreadyOwnedError → 409 session/live；释放此前所有预留后再抛错
       SESSION_DELETE_UNSUPPORTED → 422；同样释放
  4. 全部预留成功后，逐个 reservation.delete()：成功计入 purged，失败计入 failed
  5. 无论成败都 release() 尚未结束的预留（delete 成功后是幂等空操作）
  6. 有 failed → 写审计 purge-partial，再抛 500 purge/partial；否则 200
~~~

为什么先预留再删除：一次级联里的每个目标都先拿到写锁，任何一个目标被写者占用时还没开始任何删除，从而不会留下半删的级联。`reserveDeletion` 本身处理跨进程锁、原子改名、旧代际目录与崩溃残留，插件不再实现路径白名单或直接 `rm`。

## 7. 队列与启动清理

`~/.dsh/session-purge-pending.json`：

~~~json
{ "version": 1, "items": [ { "id": "…", "includeDescendants": true, "requestedAt": "…" } ] }
~~~

- 写入使用「临时文件 + rename」原子替换；损坏文件改名为 `.corrupt-<ts>` 而不是直接丢弃。
- 启动时 `apply()` 立即 `drainPending()`：重新 plan（此时会话应当都是冷的），成功或已不存在则出队，仍 live 或失败则保留待下次。
- 已知限制：如果 `session-auto-resume` 在 drain 之前恢复了某个带未完成 Turn 的会话，或恢复与删除并发，`reserveDeletion` 会以 `SessionAlreadyOwnedError` 拒绝；该条继续留在队列里等待后续启动。
- 队列与审计日志都放在 DSH home，随卸载脚本一起由用户决定是否清理。

## 8. 安全与隐私

- **认证**：路由复用 Host connection 的浏览器会话与 Origin 校验；远端未授权请求在到达插件前已被拒绝。
- **越权面**：没有新增模型工具，Agent 无法调用删除；只有人类点击菜单才会发请求。
- **确认**：服务端只校验固定令牌与 id 格式；标题确认是 UX 层防误触，不把标题当作授权凭据。
- **锁**：只用 `reserveDeletion()` 取得写锁后才删除；不绕过 live 会话，不直接修改 SQLite 或会话日志。
- **审计**：`session-purge-audit.jsonl` 记录时间、动作、会话 id、结果；不记录标题、消息正文、文件路径。
- **隐私**：删除由持久化后端执行；文件系统日志、备份或 SQLite 索引/WAL 旧页可能短期残留，不属于磁盘安全擦除。

## 9. 失败模式

| 场景 | 行为 |
|---|---|
| 后端不支持删除 | `capabilities().delete !== true` 时直接 422，不调用 `reserveDeletion`、不删除任何东西 |
| 会话在 plan 之后被打开 | execute 的二次 isLive 检查或 `reserveDeletion` 的 `SessionAlreadyOwnedError` 返回 409，此前预留全部释放 |
| 级联中某个目标被写者占用 | 预留阶段发现，释放已取预留，未执行任何 `delete()` |
| 预留成功但 `delete` 抛错 | 该项目计入 failed，其余继续尝试；写 `purge-partial` 审计并返回 500，预留被 release |
| 队列文件损坏 | 隔离为 `.corrupt-*`，不阻塞启动 |
| 启动清理时仍有 live 会话 | 该条保留，下次再试；审计记录 drain |
| 删除后客户端列表未刷新 | 客户端 `refresh()`，失败则用户下次刷新页面即可 |

## 10. 测试

已实现并跑通：

- `test/purge.test.mjs`（8 个）：请求校验、级联规划与上限、删除路由 200、live 409/202 队列、404/422、写者竞争时级联回滚、部分失败释放预留与审计、启动队列清理。
- `test/client.test.mjs`（1 个）：模块在伪 `__ModuleLoader__` 下加载、两个菜单目标注册、danger 标记、弹窗注入、快照订阅能力、标题解析与关闭；伪 require 会拒绝 `dsh-client-store` / `dsh-client-ui-primitives`。

命令见 README。真实端到端验收（安装并重启/热加载后）：

1. 新建一个会话并发一条消息，关闭标签页后重启，右键删除 → 会话目录消失、列表消失。
2. 打开一个会话，右键删除 → 弹窗提示 live，加入队列；重启 → 会话被删除（或如被自动恢复则继续留队）。
3. 删除含子代理的父会话并勾选级联 → 父子会话都消失。
4. SQLite 持久化后端下删除 → 返回 422 backend/unsupported，会话仍在。

## 11. 演进

1. **官方 live 会话销毁入口**：如果 session controller 将来公开 dispose/stop 能力，可用它替代队列，实现真正的立即删除。
2. **附件 GC**：扫描所有会话事件中的附件引用，删除无引用的 blob；需要与导出/引用服务共享索引。
3. **跨客户端通知**：删除成功后广播事件，多个打开的页面无需各自刷新。
4. **更多删除后清理**：例如 pin/archive 状态、工作区成员关系；当前依赖 DSH 自身对缺失会话的整理。

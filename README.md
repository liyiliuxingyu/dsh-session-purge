# dsh-session-purge

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）增加**会话右键「永久删除」**：把会话日志从磁盘真正抹掉，而不是只从列表里隐藏。Host 与浏览器两半都在本仓库，另带一个解压双击即可安装的便携包。

> 适用版本：DSH `0.4.0-alpha.1`（Windows 安装脚本）。插件是标准 DSH 组合包，不修改 DSH 自带包。

## 为什么需要它

DSH 0.4 的持久化后端已经提供会话删除能力（`capabilities().delete` 与 `reserveDeletion()`），但 Web UI 还没有入口。本插件补上这个缺口，并且把「不可恢复」的交互做足：危险色菜单项、输入标题确认、可选级联删除、审计日志。

删除调用 DSH 官方的 `SessionDeletionReservation`：它持有该会话的跨进程写锁，先原子改名让会话从所有查找中消失，再删除整个会话目录及旧代际日志。插件不自行改写日志文件或 SQLite；查询索引由 DSH 在后续搜索对账时收敛。

## 功能

- 左侧会话列表**右键**，或会话标题「更多操作」→ **永久删除会话…**
- 确认弹窗要求输入会话标题（标题过长时输入 `DELETE`）才能提交
- 可选**级联删除全部子会话**（沿 `SessionHeader.parentSession`，即子代理）
- 冷会话立即删除：通过后端 `reserveDeletion()` 一次性处理当前代际、历史代际、锁文件与会话目录
- 热会话（本次运行中仍有写句柄）加入**清理队列**，下次启动时自动删除（若届时仍为冷会话）
- 追加式**审计日志**：只记录会话 id、动作、结果，不记标题与正文
- 删除后自动刷新会话列表；附件对象默认保留

## 一次删除的流程

~~~text
右键会话 → 永久删除会话…
        │
        ▼
确认弹窗：输入标题 / DELETE，可选级联
        │
        ▼
POST /api/session.purge
        │
        ├─ 冷会话 ──► 预留全部目标 → reservation.delete() → 200 → 客户端刷新列表
        │
        └─ 热会话 ──► 409 session/live → 可加入队列 → 下次启动 drain → 删除
~~~

## 安装

### 方式一：DSH 插件页（推荐）

1. 把本仓库放到本机任意目录；
2. 在 DeepSeek Harness 左侧打开 **Plugins**，选择 **Add plugin**，指向该目录（或已生成的便携包 `plugin` 目录）；
3. 确认插件已经启用。支持 HMR 的运行中实例会自动加载，否则完全退出并重启 DSH。

### 方式二：便携包

1. 从 [Releases](https://github.com/liyiliuxingyu/dsh-session-purge/releases) 下载 `dsh-session-purge-0.2.0.zip`；
2. 解压到任意目录（不要在压缩包里直接运行）；
3. 完全退出 DeepSeek Harness；
4. 双击 `install.cmd`；
5. 重新启动 DeepSeek Harness。

安装器会：

- 把插件复制到 `<DSH_HOME>\plugins\dsh-session-purge`；
- 在目标 profile 的 `package.json` 中登记依赖与 bundle，并备份为 `package.json.dsh-session-purge.bak`；
- 在 `node_modules` 下建立目录联接（系统不支持时改为复制）；
- 写入后回读校验。

自定义 DSH 数据目录或多 profile：

~~~cmd
install.cmd -DshHome "D:\Users\me\.dsh" -Profile desktop
~~~

卸载：双击 `uninstall.cmd`；加 `-KeepFiles` 可保留插件文件。

### 方式三：从源码用命令行安装

~~~powershell
git clone https://github.com/liyiliuxingyu/dsh-session-purge.git
cd dsh-session-purge
dsh plugin --profile desktop add .
~~~

如果 `dsh` 不在 PATH 中，可使用安装目录里的 `resources\runtime\cli\bin\dsh.cmd`，或直接用上面的 **Plugins → Add plugin**。若 `dsh plugin add` 报 `ERR_PNPM_UNEXPECTED_STORE`（profile 从旧目录迁移过，pnpm store 指向旧路径），改用便携包安装器或插件页。

## 使用

- **冷会话**：确认后立即消失，会话日志被后端删除。
- **热会话**（本次运行中已打开或正在运行）：提示「无法立即删除」，可加入清理队列，下次启动自动删。
- **含子代理的会话**：勾选级联后按 `parentSession` 递归删除。
- 删除前建议先用内置的会话导出等方式备份。

## 工作原理

| 关注点 | 做法 |
|---|---|
| 存在性/血缘 | `sessionQuery.listSessions()` 返回 live 与 persisted 合并后的记录，`header.parentSession` 用于级联规划 |
| 立即删除 | 能力探测 `sessionPersistence.capabilities().delete`；对每个目标 `reserveDeletion(id)` 取得写锁，再调用 `reservation.delete()` |
| 原子性/安全 | 全部目标的预留成功后才开始删除；任一目标已被写入者占用则释放已取预留并返回 409，不留下半删的级联 |
| 热会话 | `listSessions()` 的 `live` 标记（以及 `sessions`/`agents` 服务）先判 live；预检期间的竞争由 `SessionAlreadyOwnedError` 拦截；写入 `~/.dsh/session-purge-pending.json`，下次 `apply()` 时清理 |
| 索引 | 删除、查询对账与缓存失效由 DSH 的持久化后端负责，插件不直接改文件或 SQLite |
| 安全 | 路由复用 Host connection 的认证与 Origin 校验；服务端校验固定确认令牌与 id 格式；不新增模型工具 |
| 审计 | `~/.dsh/session-purge-audit.jsonl`，不记录标题、正文、文件路径 |

更完整的设计取舍见 [DESIGN.md](./DESIGN.md)。

## 配置

在 profile 的 `cordis.patch.yml` 覆盖该行：

~~~yaml
- id: session-purge
  name: dsh-session-purge
  config:
    audit: true          # 默认 true
    maxTargets: 200      # 级联删除上限
    home: 'D:\Users\me\.dsh'  # 默认 DSH_HOME 或 ~/.dsh
~~~

## 目录结构

~~~text
dsh-session-purge/
├─ package.json           DSH 组合包清单（dsh.bundle + dsh.client + 显示元数据）
├─ cordis.patch.yml       组合包补丁层
├─ icon.svg               插件列表图标
├─ locale/                中英文显示标题与说明
├─ lib/
│  ├─ index.js            Host：路由、删除预留、队列、审计
│  └─ client.js           浏览器：右键菜单、确认弹窗
├─ packaging/             便携包安装脚本（install/uninstall .cmd/.ps1）
├─ scripts/
│  └─ build-package.ps1   生成 dist\dsh-session-purge-<version>.zip
├─ test/
│  ├─ purge.test.mjs      Host 单元与路由测试
│  └─ client.test.mjs     客户端注册测试
├─ DESIGN.md              设计说明
└─ README.md
~~~

## 开发与测试

Host 代码只依赖 Node 内置模块，客户端只从 DSH 的共享模块表取得 `react` 与 `react-dom`。Node 20+ 可直接运行测试：

~~~powershell
node --test test/purge.test.mjs test/client.test.mjs
~~~

- Host 测试覆盖：请求校验、级联规划与上限、删除预留与回滚、并发写者 409、部分失败审计、启动队列清理。
- Client 测试用伪 `__ModuleLoader__` 验证菜单与弹窗注册、标题解析，并断言不再加载 `dsh-client-store` 或 `dsh-client-ui-primitives`。

重新打包：

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-package.ps1
~~~

## 兼容性

- DSH `0.4.0-alpha.1`；`engines.dsh` 为 `^0.4.0-alpha.1`，不兼容的 bundle 会被 loader 跳过。
- 需要持久化后端声明 `capabilities().delete === true`。默认 JSONL 后端支持；SQLite 后端返回 `422 backend/unsupported`。
- 安装脚本仅 Windows；插件本体是标准 DSH 组合包。

## 安全与限制

- **永久删除不可恢复**，没有回收站。
- 本次运行中打开过的会话需加入队列，重启后再删除；若重启时该会话被自动恢复（例如被 `session-auto-resume` 接管），它会留在队列里等待后续启动。
- 附件对象默认保留（内容寻址、可能被其他会话共享）。
- 同一 DSH 数据目录被多个 DSH 进程同时使用时，`reserveDeletion()` 会拒绝仍被写入的会话并让其留在队列；仍建议避免并发执行删除。
- 不是磁盘安全擦除：文件系统、备份或索引/WAL 旧页可能短期残留。
- 不要把 DSH 的认证信息或会话内容写进 issue。

## 常见问题

**重启后没有出现右键菜单？**
确认 profile 的 `package.json` 中 `dsh.profile.bundles` 含 `dsh-session-purge`，并检查 DSH 启动日志是否加载了该插件；也可能被 `engines.dsh` 跳过。

**安装时报找不到 DSH 数据目录？**
先启动一次 DSH，或用 `-DshHome` 指定。

**删除后会话仍在列表里？**
客户端会调用一次 `sessions.refresh()`；若仍显示，刷新页面即可（热会话则需重启）。

## License

[MIT](./LICENSE)

# dsh-session-purge

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）增加**会话右键「永久删除」**：把会话日志从磁盘真正抹掉，而不是只从列表里隐藏。Host 与浏览器两半都在本仓库，另带一个解压双击即可安装的便携包。

> 适用版本：DSH `0.2.2-rc.5` 系列（Windows 安装脚本）。插件是标准 DSH 组合包，不修改 DSH 自带包。

## 为什么需要它

DSH 目前没有会话删除入口，`session-persistence` 也只提供 create/open/stat/list/flush。对话越积越多，旧会话只能一直留在 `~/.dsh/sessions` 里。本插件补上这个缺口，并且在交互上把「不可恢复」做足：危险色菜单项、输入标题确认、可选级联删除、审计日志。

## 功能

- 左侧会话列表**右键**，或会话标题「更多操作」→ **永久删除会话…**
- 确认弹窗要求输入会话标题（标题过长时输入 `DELETE`）才能提交
- 可选**级联删除全部子会话**（沿 `SessionHeader.parentSession`，即子代理）
- 冷会话立即删除：当前代际日志、历史代际日志、`session.lock` 和会话目录
- 热会话加入**清理队列**，下次启动时在浏览器恢复标签页之前自动删除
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
        ├─ 冷会话 ──► 预检全部目标 → 删除日志 → 200 → 客户端刷新列表
        │
        └─ 热会话 ──► 409 session/live → 可加入队列 → 下次启动 drain → 删除
~~~

## 安装

### 方式一：便携包（推荐，适合其他机器）

1. 从 [Releases](https://github.com/liyiliuxingyu/dsh-session-purge/releases) 下载 `dsh-session-purge-0.1.0.zip`；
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

### 方式二：从源码安装

~~~powershell
git clone https://github.com/liyiliuxingyu/dsh-session-purge.git
cd dsh-session-purge
dsh plugin --profile desktop add .
~~~

如果 `dsh plugin add` 报 `ERR_PNPM_UNEXPECTED_STORE`（profile 从旧目录迁移过，pnpm store 指向旧路径），改用便携包安装器，或手动注册：

1. 把仓库复制到 `<DSH_HOME>\plugins\dsh-session-purge`；
2. 在 profile 的 `dsh.profile.bundles` 追加 `dsh-session-purge`；
3. 在 profile 的 `node_modules` 下建同名目录联接。

安装完成后必须**完全退出并重启** DSH。

## 使用

- **冷会话**：确认后立即消失，会话目录被删除。
- **热会话**（本次运行中已打开）：提示「无法立即删除」，可加入清理队列，下次启动自动删。
- **含子代理的会话**：勾选级联后按 `parentSession` 递归删除。
- 删除前建议先用内置的「复制会话为 Markdown」或「下载 Session 日志」备份。

卸载后如菜单仍在，需要重启应用。

## 工作原理

| 关注点 | 做法 |
|---|---|
| 定位文件 | `sessionPersistence.stat(id).location`，只接受 `kind=jsonl` 与 `session[.vN].jsonl[.zstd]` 文件名 |
| 立即删除 | 删除会话目录内所有代际日志与 `session.lock`，空目录一并 rmdir |
| 热会话 | 第三方插件无法 dispose 已加载的 Agent，因此写入 `~/.dsh/session-purge-pending.json`，下次 `apply()` 时清理 |
| 索引 | 删除文件后 SQLite 查询索引在下一次 list/search 对账时自动移除该行，不直接改库 |
| 安全 | 路由复用 Host connection 的认证与 Origin 校验；服务端校验固定确认令牌与 id 格式 |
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
├─ package.json           DSH 组合包清单（dsh.bundle + dsh.client）
├─ cordis.patch.yml       组合包补丁层
├─ lib/
│  ├─ index.js            Host：路由、删除、队列、审计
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

Host 代码只依赖 Node 内置模块，可直接用 Node 18+ 运行测试：

~~~powershell
node --test test/purge.test.mjs test/client.test.mjs
~~~

- Host 测试覆盖：请求校验、级联规划与上限、路径白名单、目录清理与无关文件保留、路由 200/409/202/404/422、审计、启动队列清理。
- Client 测试用伪 `__ModuleLoader__` 验证菜单与弹窗注册、路径解析。

重新打包：

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-package.ps1
~~~

## 兼容性

- DSH `0.2.2-rc.5` 系列；`engines.dsh` 为 `>=0.2.2-rc.5 <0.3.0`，不兼容的 bundle 会被 loader 跳过。
- 只支持 JSONL 持久化后端（DSH 默认后端）；其他后端返回 `422 backend/unsupported`。
- 安装脚本仅 Windows；插件本体是普通 DSH 组合包。

## 安全与限制

- **永久删除不可恢复**，没有回收站。
- 本次运行中打开过的会话需重启后才能删除，或加入清理队列。
- 附件对象默认保留（内容寻址、可能被其他会话共享）。
- 同一 DSH 数据目录被多个 DSH 进程同时使用时，不加跨进程写锁。
- 不是磁盘安全擦除：SQLite/WAL 旧页可能短期残留。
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

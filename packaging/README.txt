DeepSeek Harness 右键永久删除会话 插件包
版本 0.2.0

适用版本
  DeepSeek Harness 0.4.0-alpha.1（Windows）。

安装步骤
  1. 解压本 ZIP 到任意目录，不要在压缩包里直接双击。
  2. 完全退出 DeepSeek Harness。
  3. 双击 install.cmd。
  4. 看到“安装完成”后，重新启动 DeepSeek Harness。
  5. 在左侧会话上右键，或会话标题“更多操作”，选择“永久删除会话…”。

安装做了什么
  - 把 plugin 目录复制到 <DSH_HOME>\plugins\dsh-session-purge；
  - 在 profile 的 package.json 中登记依赖与 bundle，并备份为
    package.json.dsh-session-purge.bak；
  - 在 profile 的 node_modules 下创建目录联接（系统不支持时改为复制）。

DSH_HOME 默认是 %USERPROFILE%\.dsh。自定义路径时：
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -DshHome "D:\Users\me\.dsh"
存在多个 profile 时：
  ... -Profile desktop

卸载
  双击 uninstall.cmd。默认同时删除 <DSH_HOME>\plugins\dsh-session-purge；
  运行 uninstall.ps1 时加 -KeepFiles 可保留插件文件。

使用注意
  - 永久删除不可恢复：通过 DSH 持久化后端的删除预留移除会话日志与运行记录。
  - 本次运行中仍活动的会话不能立即删除，可加入清理队列，下次启动自动删除。
  - 附件对象默认保留；需要持久化后端声明 delete 能力（默认 JSONL 支持，SQLite 不支持）。
  - 删除前建议先用内置的会话导出等方式备份。
  - 同一 DSH 数据目录被多个 DSH 进程同时使用时，reserveDeletion 会拒绝有写者的会话并让其留在队列；仍建议避免并发删除。

兼容性
  - 需要 DSH 0.4.0-alpha.1；engines.dsh 不匹配的 bundle 会被 loader 跳过。
  - 安装脚本仅限 Windows；插件本体是标准 DSH 组合包。

故障排查
  - 重启后没有菜单：确认 profile 的 package.json 中 bundles 含 dsh-session-purge，
    并查看 DSH 启动日志是否加载了该插件。
  - 提示找不到 DSH 数据目录：先启动一次 DSH，或用 -DshHome 指定。
  - 卸载后菜单仍在：需要重启应用。

文件清单
  install.cmd / install.ps1       安装
  uninstall.cmd / uninstall.ps1   卸载
  plugin\                        插件本体（package.json、lib、locale、icon.svg、cordis.patch.yml）
  README.txt                      本文件

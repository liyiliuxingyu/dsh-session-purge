DeepSeek Harness 右键永久删除会话 插件包
版本 0.1.0

适用版本
  DeepSeek Harness 0.2.2-rc.5 系列（Windows）。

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
  - 永久删除不可恢复：会删除会话日志与运行记录。
  - 本次运行中打开过的会话不能立即删除，可加入清理队列，下次启动自动删除。
  - 附件对象默认保留；只支持 JSONL 会话后端。
  - 删除前建议先用内置的“复制会话为 Markdown”或“下载 Session 日志”备份。
  - 同一 DSH 数据目录被多个 DSH 进程同时使用时，不要执行删除。

兼容性
  - 依赖 0.2.2-rc.5 系列的 Host/Client API；不兼容的 bundle 会被 loader 跳过。
  - 安装脚本仅限 Windows；插件本体是标准 DSH 组合包。

故障排查
  - 重启后没有菜单：确认 profile 的 package.json 中 bundles 含 dsh-session-purge，
    并查看 DSH 启动日志是否加载了该插件。
  - 提示找不到 DSH 数据目录：先启动一次 DSH，或用 -DshHome 指定。
  - 卸载后菜单仍在：需要重启应用。

文件清单
  install.cmd / install.ps1       安装
  uninstall.cmd / uninstall.ps1   卸载
  plugin\                        插件本体（package.json、lib、cordis.patch.yml）
  README.txt                      本文件

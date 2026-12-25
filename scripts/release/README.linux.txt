Isla Memory 独立便携版（Linux x64）
===================================

目录说明
--------
- runtime/     内置便携 Node.js 运行时（匹配原生模块 ABI）
- app/         主程序（dist/ 含 WebUI 静态资源）、生产依赖与本地 ONNX 运行时
- data/        用户数据目录（预置 data/models/bge-small-zh-v1.5/ 离线向量模型，升级时保留其余数据）
- logs/        运行日志（core-YYYYMMDD-HHmmss.out/err.log）
- start.sh     后台启动服务并等待 /healthz 就绪
- stop.sh      通过本机鉴权接口优雅停止服务（超时兜底 SIGTERM / SIGKILL）
- status.sh    查看进程 PID、内存、健康状态与最新错误日志
- core.env.example  可选配置覆盖示例（复制为 core.env 后生效）

使用前注意（重要）
------------------
1. 请解压到当前用户可写的本地目录（例如 ~/isla-memory/）。
2. SQLite WAL 写锁要求本地文件系统，请勿放在网络盘（NFS/SMB）。
3. 本包在 Ubuntu 22.04 上构建，建议运行于 Ubuntu 22.04+ / Debian 12+ 等主流 glibc 环境。

快速开始
--------
1. 执行 ./start.sh 启动服务，默认地址 http://127.0.0.1:17422/ 。
2. 首次启动请在本机浏览器（无图形界面可使用 SSH 端口转发：ssh -L 17422:127.0.0.1:17422 user@host）设置管理员访问令牌（至少 16 位）。
3. 首次启动会自动启用本地离线 ONNX Embedding（bge-small-zh-v1.5，512 维，无需手动配置）；在控制台完成：新建机器人 → 配置 OneBot WS（反向 WS 必须填写 Access Token）→ 配置提炼模型 → 签发 Host Token 填入 DSH 的 dsh-isla-memory 插件。
4. 停止服务请执行 ./stop.sh（请勿直接 kill -9，以免跳过写锁与后台工作进程清理）。

升级方法
--------
1. 执行 ./stop.sh 彻底停止服务。
2. 备份 data/ 目录（重要）。
3. 用新版压缩包中的 app/ 与 runtime/（以及启停脚本）替换旧文件，保留 data/ 与 core.env 不变。
4. 执行 ./start.sh 启动；若提示 schema 版本不匹配，程序会安全拒绝写入并给出指引，请先恢复旧版或按指引导出离线快照。

许可证
------
MPL-2.0（详见 app/LICENSE）。

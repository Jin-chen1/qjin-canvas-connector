视频直连接入

直连型号为 `seedance-2.5`（`seedance_v2.5`）、`seedance-2.0`（`seedance_v2.0_std`）、`seedance-2.0-fast`（`seedance_v2.0`）、`seedance-2.0-mini`（`seedance_v2.0_mini`）和 `seedance-2.5-flash`（`seedance_v2.5_flash`）。2.5 接受 4–30 秒、720p。2.0、2.0 Fast 和 2.0 Mini 接受 4–15 秒、720p。Flash 只接受 4–30 秒和 480p/720p。未知型号报错，不替换、不转交 Agent。

复用本机既有 doubao-direct 视频协议实现（2026-11-07/zh-ge/work/doubao-direct）。session-probe.mjs 为该项目已构建的会话与上传支持模块，desktop_session.py 为其桌面登录导入辅助程序。凭据仅在本机读取并发送到豆包对应接口，不写入任务日志。此实现使用已登录 DoubaoWork 的 Default 配置，通过 HTTP 提交视频任务，不创建聊天消息、不运行 Agent。仅在 macOS 已有登录及 uv/Python 依赖环境验证；不是官方稳定开放 API。运行时需保持相应登录。

Windows x64/ARM64登录路径与运行组件适配已加入，尚未真机验收。内置一键复刻配方修复skillId路由，不代表已实现原技能全部转写与核验步骤。原始参考视频不自动裁剪或加速，实际输入约束由上游决定。

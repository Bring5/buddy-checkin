# 安全策略

## 这个项目涉及什么敏感数据

WorkBuddy 的登录 token 等价于你的账号登录凭据，且带有效期（约 28 天）。本项目的设计目标是：
**token 只在两处存在** —— 你的本机进程内存 / 管道，以及 GitHub 仓库的 Secrets。

- 不写入文件、不打印、不提交、不进 CI 日志；
- 脚本所有输出都会过一遍脱敏（`redact`）；
- 工作流权限最小化：`permissions: contents: read`。

## 请不要这样做

- 把 `WORKBUDDY_TOKEN` 贴进 Issue、聊天记录、截图或提交信息；
- 在公开仓库里放导出的 `result.json`（含 `raw` 响应，虽已脱敏但没必要）；
- 把 token 写进 `.env` 后 `git add`（`.gitignore` 已覆盖，但仍需留意）。

## token 泄露怎么办

1. 立刻在 WorkBuddy 桌面端**退出登录**（旧 token 立即失效）；
2. 删除仓库里的相关 Secret：`gh secret delete WORKBUDDY_TOKEN`（其余 4 个同理）；
3. 检查 Actions 运行日志与 Artifact 是否被公开（私有仓库默认安全；公开仓库请清理历史 Artifact）；
4. 重新登录桌面端，重跑 `export_token` 注入新的 token。

## 报告漏洞

请通过本仓库 **Security → Report a vulnerability**（GitHub Security Advisories）私下报告，
不要开公开 Issue。请在报告里说明：影响范围、复现方式、以及你希望的处理方式。

本项目与 WorkBuddy / 腾讯官方无关，接口行为随官方客户端更新可能变化；涉及官方服务本身的安全问题
请直接反馈给官方。

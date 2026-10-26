# Buddy 加油站 · GitHub Actions 云端自动签到

每天 **10:00（北京时间 = UTC 02:00）** 自动运行一次，在同一次运行中完成 **签到** 与 **派猫猫旅行**，
并把结果通过 **QQ 邮箱** 推送给你（签到与猫猫分两节展示）。

## 目录结构

```
.github/workflows/buddy-daily.yml   # 定时任务 + 云端运行 + QQ 邮件
buddy_checkin.js                    # 签到/派猫核心脚本（云端 token 模式 + 本机导出模式）
export_token.sh                     # 本机刷新：读取登录态→导出 token→注入仓库 secret
setup.sh                            # 一键部署：建仓库、推送、注入 secret
```

## 设计要点（满足原始约束）

- **云端无本机登录态**：`buddy_checkin.js` 云端模式只读 `WORKBUDDY_TOKEN/ENDPOINT/UID/ENTERPRISE_ID/DOMAIN` 这 5 个 secret 直接发请求，
  跳过本地凭据读取与 Electron 重启。
- **token 不落盘/不回显/不进日志**：本机 `export_token.sh` 用 `gh secret set …`（管道直传，gh 2.x 已移除 `--stdin`）注入，明文只走管道；脚本对所有输出做了脱敏（`redact`）。
- **解释器不硬编码版本号**：`export_token.sh` 用 `command -v node` 取解释器、动态探测 WorkBuddy 运行时；Actions 用 `setup-node@v4` 仅指定大版本 `20`。
- **单次运行同时完成签到 + 派猫**；猫猫旅行逻辑内置：**先领已到家的旅行积分 → 再判断是否派新一趟 → 当天已派过自动跳过**。
- **猫猫失败不影响签到结论**：`success` 仅由签到决定，旅行段整体 `try/catch` 隔离。
- **接口名以实际请求为准**：全部逆向自桌面端并在本地实跑验证，无网上流传旧名。

## 你需要做的（交互两步 + 三个 secret）

> 以下命令在 **普通 PowerShell / CMD**（不是本聊天环境）里执行，因为 `gh auth login` 需要浏览器授权。

### 1. 安装并登录 GitHub CLI

```powershell
winget install --id GitHub.cli      # 若没有 winget，可用 scoop install gh
gh auth login                       # 选 GitHub.com / HTTPS，按提示浏览器授权
```

### 2. 运行一键部署

在本仓库根目录打开终端，执行：

```powershell
# 若这次就提供 QQ 邮箱凭据（MAIL_TO 可同 SMTP_USERNAME）：
$env:SMTP_USERNAME="你的QQ邮箱@qq.com"
$env:SMTP_PASSWORD="QQ邮箱授权码(非登录密码)"
$env:MAIL_TO="接收邮箱@qq.com"
bash setup.sh

# 或先不提供 QQ 凭据，跑完后再手动设：
bash setup.sh
```

脚本会自动：`git init/commit` → 创建私有仓库并推送 → 运行 `export_token.sh` 注入 token 类 secret →（若提供）注入 QQ 邮箱 secret。

### 3. 若未在第 2 步提供 QQ 凭据，手动补三个 secret

```powershell
printf '%s' '你的QQ邮箱@qq.com' | gh secret set SMTP_USERNAME
printf '%s' 'QQ邮箱授权码'       | gh secret set SMTP_PASSWORD
printf '%s' '接收邮箱@qq.com'    | gh secret set MAIL_TO
```

> **QQ 邮箱「授权码」获取方式**：登录 QQ 邮箱网页版 → **设置** → **账户** → 找到
> 「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」→ 开启 **IMAP/SMTP 服务**，按提示发短信验证后即可生成授权码。
> 该授权码**不是 QQ 密码**，也不能直接当作登录密码使用。
> 注意：QQ 邮箱要求发信 `from` 与登录邮箱一致（本方案已默认如此，SMTP_USERNAME 即 from）。

## 验证

- 进仓库 **Actions** 页面，找到 “Buddy 加油站每日签到”，点 **Run workflow** 手动跑一次。
- 成功后你的 QQ 邮箱会收到一封分两节的报告（签到结果 / 猫猫旅行状态），附件含脱敏后的原始接口返回。
- 若邮件进了垃圾箱，请在 QQ 邮箱里把发件人（即你自己的 QQ 邮箱）加为白名单/联系人。

## 维护

- **token 失效**：token 由本机登录态派生，客户端重新登录/登出后失效。届时重跑 `bash export_token.sh` 重新注入即可。
  脚本对 `401/403` 会判定 `AUTH_REJECTED` 并在邮件里告警。
- **时区说明**：GitHub cron 为 UTC，`0 2 * * *` = 北京 10:00。免费版 scheduled run 偶尔延迟数分钟属正常。
- **邮件步骤不影响领积分**：即使 QQ 邮箱 secret 暂未配置，签到/派猫已先执行，仅邮件通知会失败。

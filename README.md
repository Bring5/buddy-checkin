# buddy-checkin · WorkBuddy「Buddy 加油站」每日签到自动化

[![CI](https://github.com/Bring5/buddy-checkin/actions/workflows/ci.yml/badge.svg)](https://github.com/Bring5/buddy-checkin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](package.json)

让 WorkBuddy 的**每日签到**和**猫猫旅行（Buddy travel）**全自动完成，并把结果可靠地通知到邮箱：
云端用 GitHub Actions 定时跑，凭据由本机一次性导出的 token 注入，**云端不依赖本机登录态**。

> 本仓库源自 [xifanCode/workBuddyIntegral](https://github.com/xifanCode/workBuddyIntegral) 的实现思路，
> 在其基础上重写为「云端 Actions + 本机零常驻」的独立方案（改动记录见 `git log`）。

## 它能做什么

| 能力 | 说明 |
| --- | --- |
| 每日签到 | `POST /v2/billing/meter/daily-checkin`，幂等；已被领取时如实报告「今日已领」 |
| 猫猫旅行 | 领取已到家的旅行奖励 → 视情况派新一趟；旅行段失败绝不影响签到结论 |
| 云端运行 | GitHub Actions 定时（北京时间 01:00 / 01:30 / 02:00 三次兜底），无需本机开机 |
| 本机运行 | 一条命令在本机跑（Windows / macOS / Linux），可挂任务计划 / launchd / cron |
| 每周周报 | 每周一（北京时间）汇总**上一个自然周（周一 ~ 周日）**：每天签到状态、漏签日、本周签到积分、旅行奖励、连续天数、token 到期提醒；周一~周三自动补发并去重，同一周只发一封 |
| 不再静默 | 周报里每天都有记录或明确标出「无记录 / 未签到」；当天签到没成功时 job 直接变红，杜绝「看起来天天成功、其实没跑」 |
| Token 看护 | 自动解析 token 过期时间，剩余 ≤7 天提醒、≤3 天告警，避免静默失效 |
| 只读巡检 | `--status` 只查状态不领取，配合 `workflow_dispatch` 的 `dry_run` 先验证再上线 |

## 工作原理

```text
本机（一次性）                              云端（每天签到，每周一邮件周报）
┌──────────────────────────┐    Secrets    ┌─────────────────────────────────────────┐
│ WorkBuddy 桌面端登录态     │ ───────────▶ │ GitHub Actions（每天 3 次兜底 cron）        │
│  └─ export_token 脚本解密  │ token/uid/... │  └─ node buddy_checkin.js                │
└──────────────────────────┘               │      ├─ 签到 / 猫猫旅行                    │
                                           │      ├─ scripts/report.mjs（运行摘要）      │
                                           │      └─ 上传 checkin-result-* artifact    │
                                           │                                           │
                                           │ 每周一~周三（或手动触发）                      │
                                           │  └─ scripts/weekly.mjs 汇总上周 artifacts  │
                                           │      └─ 周报邮件 / webhook / 摘要          │
                                           └───────────────────────────────────────────┘
```

* **为什么本机要跑一次解密？** WorkBuddy 把登录态加密成 `sym-v1` 信封，解密必须用桌面端自带的
  Electron 二进制里的原生绑定，纯 Node 解不了。所以脚本在本机借助该二进制读取 token，之后
  就只把 token 交给云端。
* **token 会过期。** 它是带 `exp` 的 JWT（有效期约一个半月，以周报显示为准）。脚本会算剩余天数并在周报里提醒；
  过期后重跑一次 `export_token` 即可，不需要改代码。

## 快速开始（推荐：GitHub Actions 云端）

### 0. 交给 AI 一键部署（可选）

把下面这段直接发给**有本机终端权限**的 AI（Claude Code / Codex / DeepSeek Harness 等），它会照着 README
完成建仓、导出凭据、写 Secrets，并先跑一次只读巡检：

> 帮我部署 https://github.com/Bring5/buddy-checkin ：
> 1) 克隆到本地并复制成**我自己的** GitHub 仓库（不要直接 fork 到我的账号下使用别人仓库的 workflow）；
> 2) 确认我本机 WorkBuddy 桌面端已登录，运行 `node buddy_checkin.js --doctor` 自检；
> 3) 运行本机导出脚本（Windows 用 `export_token.ps1`，macOS / Linux 用 `export_token.sh`），把
>    `WORKBUDDY_TOKEN` 等 5 个 Secret 写入我的新仓库；
> 4) 按 README「配置邮件通知」写入 `SMTP_USERNAME` / `SMTP_PASSWORD` / `MAIL_TO`（我会提供 QQ 邮箱 SMTP 授权码）；
> 5) 运行 `gh workflow run buddy-daily.yml -f dry_run=true` 做一次只读巡检，并把结果贴给我。遇到问题按「常见问题」排查。

前置条件（缺一不可）：

| 条件 | 说明 |
| --- | --- |
| WorkBuddy 桌面端已登录 | token 只存在于客户端本地登录态，必须在本机导出 |
| AI 能执行本机命令 | 纯聊天窗口里的 AI 只能给步骤，没法替你跑脚本、写 Secret |
| GitHub 账号（自己的仓库） | 需要仓库写权限来配置 Secrets；**Secrets 不能跨仓库共享**，请用你自己的仓库 |
| QQ 邮箱 SMTP 授权码 | 邮箱「设置 → 账户 → 开启 SMTP」后生成，不是 QQ 登录密码 |

> 多人共用同一份 Secrets 会互相覆盖凭据，也会让通知邮箱串号；每个人用自己的仓库最省事。

### 1. 建仓库

Fork 本仓库，或把它复制到你自己的仓库（私有/公开都可以）。

### 2. 本机准备（只需要几分钟）

1. 安装并**登录** WorkBuddy 桌面端；
2. 安装 [Node.js 18+](https://nodejs.org/) 和 [GitHub CLI](https://cli.github.com/)，执行 `gh auth login`；
3. 在本仓库根目录运行凭据导出脚本：

```powershell
# Windows（PowerShell）
.\export_token.ps1
```

```bash
# macOS / Linux / Windows Git Bash
./export_token.sh
```

脚本会自动探测 WorkBuddy 安装路径（也可用环境变量 `WORKBUDDY_EXE` 指定），读取登录态并写入
5 个仓库 Secret：`WORKBUDDY_TOKEN`、`WORKBUDDY_UID`、`WORKBUDDY_ENDPOINT`、
`WORKBUDDY_ENTERPRISE_ID`、`WORKBUDDY_DOMAIN`。
**token 明文只在内存和管道里流转，不落盘、不回显、不进日志。**

### 3. 配置邮件通知（可选）

**邮件是可选的**：不配置这一步，签到照常运行，只是不发周报（workflow 会自动跳过邮件步骤，并在
「通知配置检查」里说明原因）。想换成企业微信 / 飞书 / Telegram 等推送，可直接配置
`NOTIFY_WEBHOOK`（见「通知」一节）。

邮件用 [dawidd6/action-send-mail](https://github.com/dawidd6/action-send-mail) 通过 QQ 邮箱 SMTP 发送，
需要三个 Secret（QQ 邮箱网页版 → 设置 → 账户 → 开启 IMAP/SMTP → 短信验证后获得**授权码**，不是登录密码）：

```powershell
"你的QQ邮箱@qq.com" | gh secret set SMTP_USERNAME
"QQ邮箱授权码"       | gh secret set SMTP_PASSWORD
"接收通知的邮箱"     | gh secret set MAIL_TO
```

> 想用别的邮箱服务？改 `.github/workflows/buddy-daily.yml` 里 `发送周报邮件` 步骤的
> `server_address / server_port / secure` 即可（163 邮箱用法相同，填授权码）。

> 想暂时不发邮件但保留配置？在仓库 **Settings → Secrets and variables → Actions → Variables** 里加一个
> `NOTIFY_EMAIL=false`，邮件步骤就会被强制跳过；删掉该变量即恢复。

### 4. 先只读巡检，再放开

Actions 页面 → `Buddy 每日签到` → **Run workflow**，勾选 `dry_run` 跑一次：
只查询状态、不领取，用来确认 Secrets 和网络都通。看到绿色且运行摘要正常后再让它每天定时跑。
手动触发同时会生成并发送**上一周**的周报（可用于补发 / 预览；定时任务靠标记 artifact 去重，手动触发不受标记限制）。

也可以用命令行触发：

```bash
gh workflow run buddy-daily.yml -f dry_run=true
gh run watch
```

## 本机运行（可选）

不想用 GitHub Actions，也可以让本机每天自己跑（需要本机常开、桌面端保持登录）：

```bash
node buddy_checkin.js --status   # 只读巡检（不领取）
node buddy_checkin.js            # 正式执行：签到 + 猫猫旅行，输出一行 JSON
node buddy_checkin.js --doctor   # 离线自检：凭据格式 / 运行时能力，不联网
node buddy_checkin.js --version  # 版本
node buddy_checkin.js --help     # 查看全部命令、选项与退出码
```

脚本会自动探测 WorkBuddy 二进制并以 `ELECTRON_RUN_AS_NODE=1` 重启自己来完成解密，无需手动指定路径
（找不到时用 `WORKBUDDY_EXE` 指定）。

<details>
<summary>挂到系统定时任务（示例）</summary>

```powershell
# Windows：每天 09:00 运行，把 JSON 追加进日志
schtasks /create /tn "WorkBuddy签到" /tr "cmd /c node E:\path\to\buddy-checkin\buddy_checkin.js >> %USERPROFILE%\workbuddy-checkin.log 2>&1" /sc daily /st 09:00
```

```bash
# macOS / Linux：crontab -e
10 9 * * * cd /path/to/buddy-checkin && /usr/bin/env node buddy_checkin.js >> ~/workbuddy-checkin.log 2>&1
```
</details>

## 输出契约

正常运行时标准输出**一行 JSON**（被 `--status` 时为巡检结果，字段略少），可直接 `jq` 消费：

```json
{
  "schema": 1,
  "script_version": "1.1.0",
  "timestamp": "2026-12-15T03:40:27.645Z",
  "mode": "cloud",
  "success": true,
  "day_signed_in": true,
  "claimed_by_job": false,
  "checkin_result": "ALREADY",
  "report": "今日已签过（今日 +100，连续 54 天，活动累计 5400 积分（签到累计发放））；Buddy 旅行中（咖啡馆）",
  "checkin": { "active": true, "today_checked_in": true, "today_credit": 100, "streak_days": 54, "total_credits": 5400 },
  "travel": { "result": "OK", "state": "out" },
  "needs_attention": false,
  "alerts": [],
  "token": { "exp": "2027-01-11T07:11:37.000Z", "expires_in_days": 27.1, "expired": false },
  "raw": []
}
```

| 字段 | 含义 |
| --- | --- |
| `mode` | `cloud`（注入 token）或 `local`（本机解密登录态） |
| `success` | 本次运行是否成功（「今日已被领取」也算成功） |
| `day_signed_in` | **今日签到是否确认完成**（真正的关键指标） |
| `claimed_by_job` | 今日积分是不是**这次运行**领到的（`false` 且 `day_signed_in=true` 说明早已被领） |
| `checkin_result` | `CLAIMED` / `ALREADY` / `INACTIVE` / `NETWORK` / `AUTH_REJECTED` / `TOKEN_EXPIRED` / … |
| `needs_attention` | 是否需要人工看一眼（脚本异常 / 旅行奖励待领取 / token 将过期等） |
| `alerts` | 人类可读的告警列表（会进日报） |
| `token` | token 过期信息（`expired` 为 true 时必须重新导出） |
| `raw` | 接口原始响应（已脱敏），排障用，不参与通知 |

> ⚠️ `checkin.total_credits` 是「Buddy 加油站」活动内**累计签到发放**的积分（例如连续 54 天 ≈ 5400），
> **不是账户里可用的积分余额**。签到接口只告诉我们「累计发了多少」，不暴露余额；
> 真实可用余额请在客户端/控制台查看（签到积分会被实际使用消耗掉）。

退出码：`0` 成功（含今日已领）；`1` 失败或需要处理 → 便于本机 cron/计划任务感知。

## 通知

* **通知是可选的**：三个通知渠道（邮件 / webhook / Actions 摘要）相互独立，任意组合都可以；
  一个都不配也完全不影响签到，任务照常跑、结果照常写进 Actions 摘要与 Artifact。
* **邮件周报（可选，默认开启）**：配置 `SMTP_USERNAME` / `SMTP_PASSWORD` / `MAIL_TO` 后，
  **每周一**发送一封周报，汇总**上一个自然周（周一 ~ 周日，北京时间）**：

  | 内容 | 说明 |
  | --- | --- |
  | 总览 | 已签到 N / 7 天、漏签日期、本周签到积分、猫猫旅行奖励积分、连续签到天数（截至周日）、活动累计积分（非账户余额）、token 到期时间 |
  | 每日明细 | 周一 ~ 周日每天一行：签到结果、连续天数、当日积分、猫猫旅行 |
  | 告警 | 漏签 / 无记录的日子、token 即将过期、数据收集失败等 |

  周报数据来自每天运行上传的 `checkin-result-<run_id>` artifacts（保留 30 天，工作流用只读的
  `actions: read` 权限读取）；同一次运行里仍会照常签到、写运行摘要并上传当天结果。
  未配置 SMTP 时邮件步骤自动跳过并在日志里说明；想临时关闭但保留配置：加仓库变量 `NOTIFY_EMAIL=false`。

  **什么时候发？** cron 用的是 UTC（`17:00 UTC` = 北京次日 01:00），GitHub 的定时任务又常有几小时延迟，
  所以周报窗口设在北京时间**周一 / 周二 / 周三**的每次运行：周一成功发送后会上传一个
  `weekly-report-<周一日期>` 标记 artifact，同一周后续运行看到标记就跳过；如果周一那几次被延迟、失败或
  邮件没发出去，周二 / 周三会自动补发。手动 `workflow_dispatch` 总会生成并发送上一周周报（可补发 / 预览）。
  按脚本输出里的 `timestamp`（UTC）换算成北京时间归日：例如周一凌晨 01:00 的运行算周一。

  想改成「只在有漏签时发」：把工作流里 `发送周报邮件` 步骤的 `if:` 加上
  `&& steps.weekly.outputs.weekly_ok != 'true'` 即可。

* **自定义 webhook（可选）**：配置 Secret `NOTIFY_WEBHOOK` 后，周报发送时工作流会 `POST` 一份 JSON：

  ```json
  {"event":"workbuddy-weekly","week_start":"2026-12-14","week_end":"2026-12-20","ok":true,
   "signed_days":7,"missed_days":0,"total_days":7,"weekly_credit":700,"travel_credit":43,
   "streak_days":59,"total_credits":5900,"alerts":[],
   "title":"[WorkBuddy] 周报 12-14 ~ 12-20 ✅ 7/7 天已签 · +700 积分","text":"…Markdown 周报…"}
  ```

  飞书/钉钉/企业微信等需要各自格式的，在 `推送周报通知（可选）` 步骤里转一下再发即可。
* **Actions 摘要**：每天运行的 Summary 页面有当天结果；周报日还会附上完整周报，历史记录随时可查。

## Secrets 一览

| Secret | 必填 | 用途 |
| --- | --- | --- |
| `WORKBUDDY_TOKEN` | ✅ | 签到凭据（`export_token` 注入，有效期约一个半月） |
| `WORKBUDDY_UID` | ✅ | 用户 ID（同上） |
| `WORKBUDDY_ENDPOINT` | 建议 | 默认 `https://copilot.tencent.com` |
| `WORKBUDDY_ENTERPRISE_ID` | 建议 | 企业/团队 ID（同上） |
| `WORKBUDDY_DOMAIN` | 建议 | 客户端域名（同上） |
| `SMTP_USERNAME` / `SMTP_PASSWORD` / `MAIL_TO` | 可选 | QQ 邮箱通知（不配则跳过发邮件） |
| `NOTIFY_WEBHOOK` | 可选 | 自定义 webhook |

## 常见问题

**Q：周报里某天显示「今日积分已被领取」，是不是没跑成功？**
不是。签到接口是幂等的；`ALREADY` 表示当天更早的时候（比如上一次定时、或你自己在客户端点了签到）
已经领过，当天的任务目标已经达成。三次 cron 互为兜底时，后两次通常都是 `ALREADY`。

**Q：周报里某天显示「无记录」或「未签到」，是什么意思？**
「无记录」= 那一天没有任何 `checkin-result-*` artifact：可能是 workflow 没运行、被 GitHub 延迟/丢弃、
脚本崩溃没上传，或者 artifact 已过 30 天保留期被清理；「未签到」= 那天有运行记录，但结果不是
`CLAIMED` / `ALREADY`（例如 `AUTH_REJECTED`、`NETWORK`）。两种情况都会列进周报告警，并在当天的运行里
把 job 标红。注意：周报从 1.2.0 上线当天起才开始有 artifact 数据，之前的日子会显示「无记录」。

**Q：周报每周几点发？为什么周一 / 周二 / 周三都可能收到？**
正常情况周一（北京时间）发出，只有一封；GitHub 定时任务延迟或失败时会顺延到周二 / 周三自动补发。
发送成功后会记录 `weekly-report-<周一日期>` 标记，同一周不会重复发。

**Q：周报说「活动累计积分 5400」，为什么我账号里没有 5400？**
两个概念：`total_credits` 是活动**累计发放**（每天 +100，54 天就是 5400），用来表示「你一共领到过多少」；
账户里显示的是**当前可用余额** = 累计发放 − 已经消耗的部分。签到接口没有余额字段，
所以脚本只汇报累计发放，余额请以客户端/控制台为准。

**Q：为什么以前「每天看起来都成功」，但 12 月 4 号之后没邮件了？**
老版本工作流在结果为 `ALREADY` 时**静默跳过邮件**，同时脚本步骤是 `continue-on-error`，
所以「没跑到 / 报错 / 被跳过」都表现为绿色。1.1.0 起：失败必红、结果文件永远可解析（脚本崩溃也能生成
占位结果），并附带 Actions Summary 与 Artifact；1.2.0 起邮件改为每周一封周报，每天都记录在周报里。

**Q：GitHub 定时任务会准点吗？**
不会，高峰期可能延迟几十分钟到几小时，偶尔会丢一次。所以工作流排了 3 次 cron，靠签到接口的
幂等性天然去重；如需更实时可换成自建 runner 或本机任务计划。

**Q：周报提示「token 剩余 N 天」/「token 已过期」怎么办？**
在本机重跑一次 `export_token.ps1`（或 `.sh`）即可：它会重新解密登录态并覆盖 5 个 Secret。
桌面端保持登录最长有效；若客户端重新登录过，请立即重跑一次。

**Q：我不想收邮件，可以完全不要通知吗？**
可以。邮件本来就是可选项：
- 不配置 `SMTP_USERNAME` / `SMTP_PASSWORD` / `MAIL_TO`，邮件步骤会自动跳过（签到照常）；
- 已配置但想临时静音：加仓库变量 `NOTIFY_EMAIL=false`；
- 想换成企业微信 / 飞书 / Telegram 等：配 `NOTIFY_WEBHOOK`，并按目标格式改一下 `推送周报通知` 步骤。
不管要不要通知，每次运行的结果都会写进 Actions Summary 和 Artifact，永久可查。

**Q：`--doctor` / 本机 `--status` 报 `NO_SESSION`？**
说明本机没有可读的 WorkBuddy 登录态：确认桌面端已安装并登录，且脚本探测到了正确的客户端
（`node buddy_checkin.js --runtime-path` 可以查看探测结果，必要时用 `WORKBUDDY_EXE` 指定）。

**Q：签到/旅行接口变了？**
接口是逆向桌面端得到的，版本升级后可能变化。先跑 `--status` 看看返回，再对照 `raw` 字段排查；
欢迎提 Issue / PR。

**Q：别人也能直接用这个项目吗？**
可以，仓库是 MIT 公开的，但「直接拿别人的仓库地址开跑」不行——每个人必须：
① 用自己的 WorkBuddy 登录态导出自己的 token；② 复制/克隆成**自己的** GitHub 仓库并写入自己的 Secrets；
③ 用自己的邮箱接收周报。原因是 Secrets 不跨仓库共享，共用凭据也会互相覆盖。
有本机终端权限的 AI 可以按上面「0. 交给 AI 一键部署」的提示词全自动完成。

**Q：这个项目能一直用吗？**
取决于 WorkBuddy 活动本身：当前「Buddy 加油站」活动 `end_time` 为 2026-12-31 23:59:59，活动结束后签到接口会返回
`INACTIVE`（脚本会如实报告，不会误报成功）；接口是逆向的，客户端大版本升级后也可能变化。另外打卡 token
有效期约 45 天，到期前脚本会提醒，重跑一次导出脚本即可续期。

## 安全与隐私

* token 等价于登录凭据：只放在 GitHub Secrets 或本机进程内存里，不要提交进仓库、不要贴到聊天工具。
* 输出统一脱敏：`raw` 响应体里不会出现 token；脚本日志只记路径与响应体。
* 紧凑权限：工作流只申请 `contents: read`（检出仓库）和 `actions: read`（只读 artifacts 生成周报），不写仓库、不建 release。
* 撤销：`gh secret delete WORKBUDDY_TOKEN`，并在 WorkBuddy 客户端**退出登录**即可让 token 立刻失效。
* 发现安全问题请走 [SECURITY.md](SECURITY.md) 里的私下渠道，不要公开 Issue。

## 版本历史

* **1.2.0** — 邮件通知从「每日」改为「每周一汇总上一周（周一 ~ 周日）」的周报：新增 `scripts/weekly.mjs`
  从 `checkin-result-*` artifacts 收集结果、汇总每日明细 / 漏签 / 积分 / 旅行奖励 / token 提醒；周一~周三
  自动补发 + 标记 artifact 去重；手动触发可补发预览；工作流增加 `actions: read` 权限。
* **1.1.1** — 邮件通知改为可选（未配置 SMTP 自动跳过）、新增 `NOTIFY_EMAIL=false` 静音开关与通知配置检查步骤。
* **1.1.0** — 通知不再静默（每次运行都发日报，失败 job 标红）；`result.json` 永远可解析；
  新增 `scripts/report.mjs`、Actions Summary、Artifact、自定义 webhook；新增
  `--status` 只读巡检与 `dry_run` 输入；运行时探测重写（Windows 支持 `versions/<ver>/` 安装形态）；
  token 过期看护（≤7 天提醒 / ≤3 天告警）；新增 `--runtime-path`、`--version`、`--help`；
  补充 CHANGELOG、EditorConfig、Dependabot、Issue/PR 模板与单元测试。详见 [CHANGELOG.md](CHANGELOG.md)。
* **1.0.x** — 云端 Actions 初版：本机导出 token + 定时签到 + QQ 邮箱通知。

## 许可

[MIT](LICENSE)。接口与实现思路参考自 [xifanCode/workBuddyIntegral](https://github.com/xifanCode/workBuddyIntegral)，
感谢原作者；本项目与 WorkBuddy / 腾讯无关联，仅供个人学习与自动化使用，请遵守相关服务条款。

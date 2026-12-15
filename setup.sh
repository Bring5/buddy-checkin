#!/usr/bin/env bash
# ============================================================================
# Buddy 加油站 · GitHub Actions 云端部署一键脚本（需在本仓库根目录运行）
#
# 前置（交互两步，必须你本人完成）：
#   1) 安装 gh 并登录：  winget install --id GitHub.cli   （或 scoop install gh）
#                        gh auth login        # 浏览器 OAuth，选 GitHub.com / HTTPS
#   2) 准备好 QQ 邮箱授权码（非登录密码），运行本脚本时通过环境变量传入，或事后手动设。
#
# 本脚本会自动完成：
#   - git init / add / commit（若尚未初始化）
#   - 在 GitHub 创建私有仓库并推送
#   - 运行 export_token.sh 把 token 类 secret 注入仓库
#   - 若提供了 QQ 邮箱凭据，一并注入 SMTP secret
#
# 用法：
#   ./setup.sh
#   SMTP_USERNAME=your@qq.com SMTP_PASSWORD=xxxx MAIL_TO=your@qq.com ./setup.sh
# ============================================================================
set -euo pipefail

cd "$(dirname "$0")"

echo "=== [1/5] 校验 gh CLI 与登录态 ==="
command -v gh >/dev/null 2>&1 || { echo "错误：未找到 gh。请先 'winget install --id GitHub.cli' 并 'gh auth login'。"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "错误：gh 未登录。请先运行 'gh auth login'（浏览器授权）。"; exit 1; }

echo "=== [2/5] git 初始化并提交 ==="
if [ ! -d .git ]; then git init -q; fi
git add -A
if git diff --cached --quiet; then
  echo "（无新改动，跳过提交）"
else
  git commit -q -m "chore: Buddy 加油站自动签到与派猫猫旅行" && echo "已提交"
fi

echo "=== [3/5] 创建私有仓库并推送 ==="
REPO_NAME="buddy-checkin"
if git remote get-url origin >/dev/null 2>&1; then
  echo "（已存在 remote origin，跳过建库）"
else
  gh repo create "$REPO_NAME" --private --source=. --remote=origin --push -y \
    && echo "仓库已创建并推送：$(gh repo view --json url -q .url)"
fi

echo "=== [4/5] 注入 token 类 secret（读取本机登录态，明文不落盘/不回显） ==="
# 注意：导出需要 WorkBuddy 桌面端已安装并登录；Windows 下也可用 export_token.ps1
./export_token.sh

echo "=== [5/5] 注入 QQ 邮箱 secret（如本次提供了） ==="
if [ -n "${SMTP_USERNAME:-}" ] && [ -n "${SMTP_PASSWORD:-}" ] && [ -n "${MAIL_TO:-}" ]; then
  printf '%s' "$SMTP_USERNAME" | gh secret set SMTP_USERNAME
  printf '%s' "$SMTP_PASSWORD" | gh secret set SMTP_PASSWORD
  printf '%s' "$MAIL_TO"       | gh secret set MAIL_TO
  echo "QQ 邮箱 secret 已注入。"
else
  echo "未提供 QQ 邮箱凭据，请手动设置（三选，均不回显）："
  echo "  printf '%s' '你的QQ邮箱@qq.com' | gh secret set SMTP_USERNAME"
  echo "  printf '%s' 'QQ授权码'          | gh secret set SMTP_PASSWORD"
  echo "  printf '%s' '接收邮箱(可同号)'  | gh secret set MAIL_TO"
fi

echo
echo "=== 完成 ==="
echo "请在仓库 Settings → Actions → General 确认工作流已启用（默认开启）。"
echo "先在 Actions 页面点 'Run workflow' 并勾选 dry_run 做只读巡检，确认无误后即可等定时任务："
echo "  每天北京时间 01:00 / 01:30 / 02:00 各跑一次（UTC 17:00/17:30/18:00），互为兜底、靠幂等去重。"
echo "注意：token 由本机登录态派生，客户端重新登录/登出后会失效；届时重跑 './export_token.sh' 重新注入即可。"
echo "QQ 邮箱授权码获取：QQ 邮箱网页版 → 设置 → 账户 → 开启 IMAP/SMTP 服务 → 短信验证后获取（非 QQ 密码）。"
echo "可选：'printf %s <webhook> | gh secret set NOTIFY_WEBHOOK' 启用自定义通知。"
echo "如需开源：gh repo edit --visibility public --accept-visibility-change-consequences"

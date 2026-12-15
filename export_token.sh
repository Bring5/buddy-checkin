#!/usr/bin/env bash
# ============================================================================
# WorkBuddy 登录态 → GitHub Actions Secrets（macOS / Linux / Git Bash on Windows）
#
# 作用：读取本机 WorkBuddy 桌面端登录态 → 解密导出 → 通过 gh CLI 注入当前仓库的
#       secret（WORKBUDDY_TOKEN / WORKBUDDY_ENDPOINT / WORKBUDDY_UID /
#       WORKBUDDY_ENTERPRISE_ID / WORKBUDDY_DOMAIN）。云端 Actions 只从 secret 读取，
#       因此「云端签到」不需要把本机登录态带上去。
#
# 安全约束（务必遵守）：
#   - token 明文只存在于进程内存与管道，绝不写文件、绝不回显、绝不进日志；
#   - 运行时路径复用 buddy_checkin.js 的探测逻辑（--runtime-path），不在这里硬编码。
#
# 何时重跑：客户端重新登录后、或收到「token 即将过期 / 已过期」提醒时。
#
# 前置：已安装并登录 WorkBuddy 桌面端；已安装并 `gh auth login`。
# 用法：./export_token.sh                 # 在仓库根目录
#       WORKBUDDY_EXE=/path/to/exe ./export_token.sh
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

SCRIPT="$SCRIPT_DIR/buddy_checkin.js"
[ -f "$SCRIPT" ] || { echo "错误：未找到 buddy_checkin.js（应与本脚本同目录）"; exit 1; }

# 0) 避免环境里残留的云端 token 干扰本机导出逻辑
unset WORKBUDDY_TOKEN WB_BUDDY_REEXEC

# 1) node 解释器
NODE_BIN="$(command -v node || command -v nodejs || true)"
if [ -z "$NODE_BIN" ]; then
  echo "错误：未找到 node 解释器，请先安装 Node.js 18+"; exit 1
fi

# 2) 复用脚本自身的运行时探测（避免两处维护探测逻辑）
json_field() { # $1=json $2=field
  printf '%s' "$1" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s.trim());console.log(o["'"$2"'"]||"")}catch(e){console.log("")}})'
}
RUNTIME=""
if [ -n "${WORKBUDDY_EXE:-}" ] && [ -x "${WORKBUDDY_EXE}" ]; then
  RUNTIME="${WORKBUDDY_EXE}"
else
  PROBE="$("$NODE_BIN" "$SCRIPT" --runtime-path 2>/dev/null || true)"
  RUNTIME="$(json_field "$PROBE" runtime)"
fi
if [ -z "$RUNTIME" ] || [ ! -x "$RUNTIME" ]; then
  echo "错误：未探测到 WorkBuddy 客户端，请先安装并登录桌面端，或用 WORKBUDDY_EXE 指定可执行文件"; exit 1
fi
echo "WorkBuddy 运行时：$RUNTIME"

# 3) gh CLI 与登录态
command -v gh >/dev/null 2>&1 || { echo "错误：未找到 gh CLI，请先安装并 gh auth login"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "错误：gh 未登录，请先 gh auth login"; exit 1; }

# 4) 导出 token（ELECTRON_RUN_AS_NODE=1 让客户端二进制以 Node 运行时执行脚本）
export ELECTRON_RUN_AS_NODE=1
OUT="$("$RUNTIME" "$SCRIPT" --export-token 2>/dev/null)" || {
  echo "错误：导出 token 失败（请确认桌面端已登录）"; exit 1
}
unset ELECTRON_RUN_AS_NODE

RESULT="$(json_field "$OUT" result)"
if [ -n "$RESULT" ] && [ "$RESULT" != "OK" ]; then
  echo "错误：导出失败（$RESULT）；未写入任何 secret"; exit 1
fi

TOKEN="$(json_field "$OUT" token)"
ENDPOINT="$(json_field "$OUT" endpoint)"
UIDV="$(json_field "$OUT" uid)"
ENT="$(json_field "$OUT" enterpriseId)"
DOM="$(json_field "$OUT" domain)"

if [ -z "$TOKEN" ]; then
  echo "错误：未能解析到 token（导出输出异常），已中止，未写入任何 secret"; exit 1
fi

# 5) 通过管道注入 secret（--stdin 已在新版 gh 移除；管道直传既兼容也不进命令行/日志）
set_secret() { # $1=name $2=value
  if [ -z "$2" ]; then
    echo "跳过 $1（导出值为空，保留仓库里已配置的旧值）"
    return 0
  fi
  printf '%s' "$2" | gh secret set "$1" || { echo "错误：写入 secret $1 失败"; exit 1; }
}
set_secret WORKBUDDY_TOKEN "$TOKEN"
set_secret WORKBUDDY_ENDPOINT "$ENDPOINT"
set_secret WORKBUDDY_UID "$UIDV"
set_secret WORKBUDDY_ENTERPRISE_ID "$ENT"
set_secret WORKBUDDY_DOMAIN "$DOM"

# 6) 只确认脱敏长度，绝不回显明文
MASK_LEN="$(printf '%s' "$TOKEN" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.length))')"
echo "已注入 5 个 secret（token 长度 ${MASK_LEN}）。token 明文未写文件、未回显、未进日志。"
echo "如需撤销：gh secret delete WORKBUDDY_TOKEN"

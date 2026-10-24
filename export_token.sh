#!/usr/bin/env bash
# ============================================================================
# WorkBuddy「Buddy 加油站」本地 token 刷新脚本（仅在本机、且已登录客户端时运行）
#
# 作用：读取本机 WorkBuddy 桌面端登录态 → 解密导出 token → 通过 gh CLI 注入
#       当前 GitHub 仓库的 secret（WORKBUDDY_TOKEN / WORKBUDDY_ENDPOINT /
#       WORKBUDDY_UID / WORKBUDDY_ENTERPRISE_ID / WORKBUDDY_DOMAIN）。
#       云端 Actions 从这些 secret 读取，做到「云端无本机登录态」。
#
# 安全约束（务必遵守）：
#   - token 明文只存在于进程内存与管道，绝不写文件、绝不回显、绝不进日志；
#   - 解释器与运行时路径均动态获取，不硬编码任何版本号。
#
# 前置：已安装并登录 WorkBuddy 桌面端；已安装并 `gh auth login` 登录 GitHub。
# 用法：./export_token.sh          （可用 WORKBUDDY_EXE=... 显式指定客户端路径）
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$SCRIPT_DIR/buddy_checkin.js"
[ -f "$SCRIPT" ] || { echo "错误：未找到 buddy_checkin.js（应与本脚本同目录）"; exit 1; }

# 1) 动态获取 node 解释器（不硬编码版本/路径）
NODE_BIN="$(command -v node || command -v nodejs || true)"
if [ -z "$NODE_BIN" ]; then
  echo "错误：未找到 node 解释器（command -v node 失败），请先安装 Node.js"; exit 1
fi

# 2) 动态探测 WorkBuddy 桌面端运行时（二进制名固定，不含版本号；优先 WORKBUDDY_EXE）
RUNTIME=""
if [ -n "${WORKBUDDY_EXE:-}" ] && [ -f "${WORKBUDDY_EXE}" ]; then
  RUNTIME="${WORKBUDDY_EXE}"
else
  case "$(uname -s 2>/dev/null)" in
    Darwin)
      for app in "/Applications/WorkBuddy.app" "$HOME/Applications/WorkBuddy.app"; do
        [ -d "$app" ] || continue
        exe="$(defaults read "$app/Contents/Info" CFBundleExecutable 2>/dev/null || echo WorkBuddy)"
        cand="$app/Contents/MacOS/$exe"
        [ -x "$cand" ] && { RUNTIME="$cand"; break; }
      done ;;
    *)
      local_dir="${LOCALAPPDATA:-$HOME/AppData/Local}"
      for c in "$local_dir/Programs/WorkBuddy/WorkBuddy.exe" \
               "${PROGRAMFILES:-/c/Program Files}/WorkBuddy/WorkBuddy.exe" \
               "${PROGRAMFILES(X86):-/c/Program Files (x86)}/WorkBuddy/WorkBuddy.exe" \
               "/d/LenovoSoftstore/Install/WorkBuddy/WorkBuddy.exe"; do
        [ -f "$c" ] && { RUNTIME="$c"; break; }
      done ;;
  esac
fi
[ -n "$RUNTIME" ] || { echo "错误：未找到 WorkBuddy 客户端，请先安装并登录（或用 WORKBUDDY_EXE 指定）"; exit 1; }

# 3) 校验 gh CLI
command -v gh >/dev/null 2>&1 || { echo "错误：未找到 gh CLI，请先安装并 `gh auth login`"; exit 1; }

# 4) 导出 token（仅向 stdout 写一行 JSON；不回显、不落盘）
export ELECTRON_RUN_AS_NODE=1
OUT="$("$RUNTIME" "$SCRIPT" --export-token 2>/dev/null)" || {
  echo "错误：导出 token 失败（上方脱敏错误信息）；未写入任何 secret"; exit 1
}

# 用 node 解析 JSON 各字段（token 仅用于管道，不打印）
parse_field() {
  printf '%s' "$OUT" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s.trim());console.log(o["'"$1"'"]||"")}catch(e){console.log("")}})'
}
TOKEN="$(parse_field token)"
ENDPOINT="$(parse_field endpoint)"
UIDV="$(parse_field uid)"
ENT="$(parse_field enterpriseId)"
DOM="$(parse_field domain)"

if [ -z "$TOKEN" ]; then
  echo "错误：未能解析到 token（导出输出异常），已中止，未写入任何 secret"; exit 1
fi

# 5) 通过 gh 注入 secret（--stdin 避免 token 进入命令行参数/日志）
printf '%s' "$TOKEN"    | gh secret set WORKBUDDY_TOKEN --stdin
printf '%s' "$ENDPOINT" | gh secret set WORKBUDDY_ENDPOINT --stdin
printf '%s' "$UIDV"     | gh secret set WORKBUDDY_UID --stdin
printf '%s' "$ENT"      | gh secret set WORKBUDDY_ENTERPRISE_ID --stdin
printf '%s' "$DOM"      | gh secret set WORKBUDDY_DOMAIN --stdin

# 6) 不回显明文；仅确认脱敏后长度
MASK_LEN="$(printf '%s' "$TOKEN" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.length))')"
echo "已成功将 WORKBUDDY_TOKEN（长度 ${MASK_LEN}）、WORKBUDDY_ENDPOINT、WORKBUDDY_UID 等注入当前仓库 secret。"
echo "token 明文未写文件、未回显、未进日志。云端 Actions 将从 secret 读取，无需本机登录态。"

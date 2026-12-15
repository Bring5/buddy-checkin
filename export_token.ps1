#Requires -Version 5.1
<#
.SYNOPSIS
  把本机 WorkBuddy 登录态导出成 GitHub Actions Secrets（云端签到用）。

.DESCRIPTION
  一次性/定期在本机运行：读取 WorkBuddy 桌面端登录态 → 解密 → 注入当前仓库的
  WORKBUDDY_TOKEN / WORKBUDDY_UID / WORKBUDDY_ENDPOINT / WORKBUDDY_ENTERPRISE_ID /
  WORKBUDDY_DOMAIN 五个 secret。token 明文只在进程内存与管道中流动，不落盘、不回显。

  当客户端重新登录、或日报提醒「token 即将过期/已过期」时，重跑本脚本即可刷新。

.PARAMETER Repo
  目标仓库，默认取当前目录的 origin（需先 cd 到仓库根目录并 gh auth login）。

.EXAMPLE
  cd E:\path\to\buddy-checkin
  .\export_token.ps1

.NOTES
  前置：已安装并登录 WorkBuddy 桌面端；已安装 gh CLI 并 `gh auth login`。
#>
[CmdletBinding()]
param(
  [string]$Repo = ''
)

# 用 Continue 而不是 Stop：Windows PowerShell 5.1 下，原生程序写 stderr（gh / node 都会）
# 在 Stop 模式里会被当成终止性错误，导致脚本在自己的错误提示之前就崩掉。
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

function Fail([string]$Message) {
  Write-Host "错误：$Message" -ForegroundColor Red
  exit 1
}

# 0) 别让环境里残留的云端 token 影响本机导出逻辑
Remove-Item Env:WORKBUDDY_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:WB_BUDDY_REEXEC -ErrorAction SilentlyContinue

# 1) node
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Fail '未找到 node，请先安装 Node.js 18+' }

$script = Join-Path $PSScriptRoot 'buddy_checkin.js'
if (-not (Test-Path -LiteralPath $script)) { Fail '未找到 buddy_checkin.js（应与本脚本同目录）' }

# 2) gh CLI 与登录态
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail '未找到 gh CLI，请先安装并执行 gh auth login' }
& gh auth status *> $null
if ($LASTEXITCODE -ne 0) { Fail 'gh 未登录，请先执行 gh auth login' }

# 3) 复用脚本自身的运行时探测（避免两处维护）
$runtimeJson = & $node $script --runtime-path 2>$null | Select-Object -Last 1
try { $runtimeInfo = $runtimeJson | ConvertFrom-Json } catch { Fail '无法解析运行时探测结果' }
$runtime = [string]$runtimeInfo.runtime
if (-not $runtime -or -not (Test-Path -LiteralPath $runtime)) {
  Fail '未探测到 WorkBuddy 客户端。请先安装并登录桌面端，或用 WORKBUDDY_EXE 指定可执行文件路径。'
}
Write-Host "WorkBuddy 运行时：$runtime"

# 4) 导出（ELECTRON_RUN_AS_NODE=1 让客户端二进制以 Node 运行时执行本脚本）
$env:ELECTRON_RUN_AS_NODE = '1'
try {
  $raw = & $runtime $script --export-token 2>$null | Select-Object -Last 1
} finally {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
}
if (-not $raw) { Fail '导出 token 失败（无输出）。请确认桌面端已登录。' }

try { $data = $raw.Trim() | ConvertFrom-Json } catch { Fail '导出结果不是合法 JSON，已中止（未写入任何 secret）' }
if ($data.result -and $data.result -ne 'OK') { Fail "导出失败：$($data.report)" }

$token    = [string]$data.token
$endpoint = [string]$data.endpoint
$uid      = [string]$data.uid
$ent      = [string]$data.enterpriseId
$domain   = [string]$data.domain

if (-not $token) { Fail '未能解析到 token（导出输出异常），已中止，未写入任何 secret' }

# 5) 通过 stdin 注入 secret（token 不出现在命令行参数里，也不回显）
$secrets = [ordered]@{
  WORKBUDDY_TOKEN          = $token
  WORKBUDDY_ENDPOINT       = $endpoint
  WORKBUDDY_UID            = $uid
  WORKBUDDY_ENTERPRISE_ID  = $ent
  WORKBUDDY_DOMAIN         = $domain
}
foreach ($name in $secrets.Keys) {
  $value = $secrets[$name]
  if ([string]::IsNullOrWhiteSpace($value)) {
    Write-Host "跳过 $name（导出值为空，保留仓库里已配置的旧值）" -ForegroundColor Yellow
    continue
  }
  if ($Repo) { $value | & gh secret set $name --repo $Repo } else { $value | & gh secret set $name }
  if ($LASTEXITCODE -ne 0) { Fail "写入 secret $name 失败" }
}

# 6) 只输出脱敏信息
$masked = if ($token.Length -ge 8) { $token.Substring(0, 4) + '…' + $token.Substring($token.Length - 2) } else { '***' }
Write-Host ''
Write-Host "已注入 5 个 secret（token 长度 $($token.Length)，样式 ${masked}）" -ForegroundColor Green
Write-Host 'token 明文未写文件、未回显、未进日志；云端 Actions 直接从 secret 读取。'
Write-Host '如需撤销：gh secret delete WORKBUDDY_TOKEN' -ForegroundColor DarkGray

$token = $null
$data = $null

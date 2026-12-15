#!/usr/bin/env node
'use strict';
/*
* WorkBuddy「Buddy 加油站」本机自动化（Node.js 版 —— 零 Python 依赖）。
 * Copyright (c) 2026 xifan · https://github.com/xifanCode/workBuddyIntegral
 * 本项目基于上述作者的 MIT 原始实现二次开发（版权与许可说明见 LICENSE；二创改动见 git log）。
 *
 * 一次运行做两件事：
 *   1. 签到（check-in）—— 这是权威结论：签到成功就算成功。
 *   2. 派猫猫旅行（Buddy travel）—— 先「领掉已经到家的旅行积分」，再「判断能不能派新的一趟」。
 *      今天已经派过（状态为 traveling）就不再派。旅行段整体隔离，失败绝不影响签到结论。
 *
 * 为什么不需要 Python：
 *   解密 sym-v1 加密凭据必须使用 WorkBuddy 桌面端自带的 Electron 二进制
 *   （原生绑定 electron_browser_workbuddy_storage 只存在于该二进制中，纯 node 没有）。
 *   因此本脚本直接用该二进制当作 JS 运行时来跑自己 —— 不引入任何新的外部依赖，
 *   唯一前提就是「已安装并登录 WorkBuddy 桌面端」（这本来就是使用前提）。
 *
 * 两种运行形态（同一份代码）：
 *   A. 本机运行：node buddy_checkin.js
 *      脚本会自动探测 WorkBuddy 桌面端二进制，并以 ELECTRON_RUN_AS_NODE=1 重启自己，
 *      借助其原生绑定解密本机登录态（sym-v1）。可用 WORKBUDDY_EXE 指定客户端路径。
 *   B. 云端运行（GitHub Actions）：设置 WORKBUDDY_TOKEN 环境变量即进入「云端模式」，
 *      跳过 Electron 重启与本机凭据读取，直接用注入的 token 发请求（见 .github/workflows/buddy-daily.yml）。
 *
 * 用法（node buddy_checkin.js [命令]）：
 *   （无参数）    每日自动化：签到 + 派猫猫旅行，标准输出打印一行 JSON
 *   --status      只读巡检：查签到/旅行状态与 token 剩余有效期，不做任何领取（dry run）
 *   --doctor      离线检查凭据格式 / 运行时能力，不解密、不联网
 *   --export-token 导出本机登录态（JSON 单行；供 export_token 脚本注入 GitHub Secrets）
 *   --runtime-path 打印探测到的 WorkBuddy 可执行文件路径（不含任何凭据，供脚本复用探测逻辑）
 *   --version     打印脚本版本
 *
 * 安全约束：
 *   - token 只从本机登录态文件或环境变量读取，仅存于本进程内存；所有输出都会过一次脱敏。
 *   - 日志只记 path 与响应体，绝不记请求头（含 token）。
 *   - 退出码：0 成功（含「今日已被领取」）；1 失败 / 走查需处理。
 *
 * ENDPOINTS（逆向自桌面端，全部打官方同一 endpoint https://copilot.tencent.com）：
 *   签到：POST /v2/billing/meter/checkin-activity-status      查今日是否已领
 *         POST /v2/billing/meter/daily-checkin                领取今日积分（幂等）
 *   旅行：GET  /v2/activity/growth/buddy/travel/status        查旅行状态
 *         POST /v2/activity/growth/buddy/travel/claim         领已到家的旅行礼物
 *         GET  /v2/activity/growth/buddy/travel/config        查可派地点
 *         POST /v2/activity/growth/buddy/travel/depart        派新一趟
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

// ===== 云端模式（GitHub Actions 等无本机登录态环境）=====
// 当通过 secret 注入 WORKBUDDY_TOKEN 时，跳过 Electron 重启与本地凭据读取，
// 直接用注入的 token 发起请求；token 仅存在于进程内存与请求头，绝不打印/落盘。
if (process.env.WORKBUDDY_TOKEN) {
  process.env.WB_BUDDY_REEXEC = '1'; // 阻止脚本尝试启动 Electron 二进制（云端无该二进制）
}

// ---------- 常量 ----------
const VERSION = '1.1.1';
const SCHEMA = 1;                 // 输出 JSON 的 schema 版本（向后兼容只在主版本变更）
const TOKEN_EXPIRY_WARN_DAYS = 7; // token 剩余有效天数低于此值即提醒刷新
const TOKEN_EXPIRY_ALERT_DAYS = 3; // 低于此值视为需要处理（邮件告警/任务标红）
const DEFAULT_ENDPOINT = 'https://copilot.tencent.com';
const AUTH_BASENAME = path.join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
const CLI_AUTH_BASENAME = path.join('CodeBuddyExtension', 'Data', 'Public', 'auth',
  'Tencent-Cloud.coding-copilot.info');
const REQUEST_TIMEOUT = 30;
const NETWORK_RETRY_DELAYS = [5, 15, 30, 60, 90];
const SERVER_RETRY_DELAYS = [3, 10];
const CODE_NO_NETWORK = -1;   // 连不上/超时
const CODE_BUDGET_OUT = -2;   // 本次运行时间预算耗尽，主动放弃
const TOKEN_LIMIT = 32768;
const AUTH_INPUT_LIMIT = 65536;
const AUTH_HELPER_TIMEOUT = 10.0;
const AUTH_OUTPUT_LIMIT = 65536;
const DEFAULT_BUDGET_SECONDS = 420.0;

const HELP = [
  '用法: node buddy_checkin.js [命令]',
  '',
  '命令:',
  '  run              默认。签到 + 领取/派发猫猫旅行，输出一行 JSON',
  '  --status         只读巡检：只查询今日签到状态，不做任何领取',
  '  --doctor         本机环境自检（运行时、登录态、解密链路）',
  '  --export-token   导出打卡凭据 JSON（含敏感信息，仅供写入 CI Secrets）',
  '  --runtime-path   只探测 WorkBuddy 运行时路径（不含凭据）',
  '  --version        打印脚本版本',
  '  --help, -h       打印本帮助',
  '',
  '运行模式:',
  '  本机模式  读取本机 WorkBuddy 桌面端的加密登录态（需已登录）',
  '  云端模式  设置了 WORKBUDDY_TOKEN 等环境变量后在 CI 里运行，不依赖桌面端',
  '',
  '环境变量:',
  '  WORKBUDDY_TOKEN / WORKBUDDY_UID / WORKBUDDY_ENDPOINT /',
  '  WORKBUDDY_ENTERPRISE_ID / WORKBUDDY_DOMAIN   打卡凭据（云端模式必填 TOKEN/UID）',
  '  WORKBUDDY_BUDGET_SECONDS                     单次运行时间预算，默认 420 秒',
  '  WORKBUDDY_EXE                                手动指定 WorkBuddy 运行时路径',
  '',
  '退出码: 0 成功（含「今日已领」）；1 失败或需要人工处理',
  '文档: https://github.com/Bring5/buddy-checkin',
].join('\n');

const AUTH_REASONS = {
  INVALID_FORMAT: '登录凭据格式无效，请检查凭据来源和客户端版本',
  UNSUPPORTED_ENVELOPE: '尚不支持此加密凭据格式，请更新脚本',
  RUNTIME_NOT_FOUND: '未找到 WorkBuddy 客户端，请用 WORKBUDDY_EXE 指定',
  INVALID_RUNTIME_PATH: 'WORKBUDDY_EXE 不是可用的可执行文件',
  RUNTIME_UNAVAILABLE: '客户端运行时不支持所需的原生存储接口',
  KEY_MISMATCH: '凭据与所选客户端的密钥不匹配',
  DECRYPT_FAILED: '加密凭据解密失败，请检查客户端版本及凭据',
  HELPER_TIMEOUT: '凭据处理超时，请稍后重试',
  HELPER_PROTOCOL: '客户端凭据助手返回无效结果',
  MISSING_SESSION: '登录态不完整（缺少 accessToken 或 uid），请先登录客户端',
};

// ---------- 敏感值集合：解密出的 token 仅存于此，用于输出前脱敏 ----------
const _sensitive_values = new Set();

function redact(text) {
  let out = String(text);
  for (const v of _sensitive_values) {
    if (v && out.includes(v)) out = out.split(v).join('[REDACTED]');
  }
  return out;
}

class AuthError extends Error {
  constructor(reason, result) {
    super(AUTH_REASONS[reason] || '本地未找到有效登录会话，请先登录客户端');
    this.name = 'AuthError';
    this.reason = reason;
    this.result = result || 'AUTH_ERROR';
  }
  output() {
    return { result: this.result, reason: this.reason, report: this.message, needs_attention: true };
  }
}

function authFail(reason, result) { throw new AuthError(reason, result); }

// ---------- 时间预算（单调时钟） ----------
const _t0 = process.hrtime.bigint();
let _started_at = null;
function monotonic() { return Number(process.hrtime.bigint() - _t0) / 1e9; }
function startBudget() { _started_at = monotonic(); }
function budgetLeft() {
  return _started_at === null ? DEFAULT_BUDGET_SECONDS : DEFAULT_BUDGET_SECONDS - (monotonic() - _started_at);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 解密助手（进程内直接调用原生绑定，无需子进程） ----------
// 仅支持 sym-v1 / suite 1。逻辑原样取自桌面端逆向实现。
const inputLimit = AUTH_INPUT_LIMIT;
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function b64(value, length) {
  if (typeof value !== 'string' || value.length > inputLimit) authFail('INVALID_FORMAT');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || (length !== undefined && bytes.length !== length)) {
    authFail('INVALID_FORMAT');
  }
  return bytes;
}

function utf8(bytes) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) authFail('INVALID_FORMAT');
  return text;
}

function nativeStorage() {
  try {
    const storage = process._linkedBinding('electron_browser_workbuddy_storage');
    if (typeof storage.loggerGet !== 'function') authFail('RUNTIME_UNAVAILABLE');
    return storage;
  } catch (_) {
    authFail('RUNTIME_UNAVAILABLE');
  }
}

function nativeStorageAvailable() {
  try {
    const storage = process._linkedBinding('electron_browser_workbuddy_storage');
    return typeof storage.loggerGet === 'function';
  } catch (_) { return false; }
}

/** 把会话里的 accessToken 字段解成 {keyId, nonce, tag, ciphertext} */
function decodeEnvelope(value) {
  if (!isObject(value) || Object.keys(value).sort().join(',') !== '$wbEncrypted,envelope'
    || value.$wbEncrypted !== 1) {
    authFail('UNSUPPORTED_ENVELOPE');
  }
  let envelope;
  try { envelope = JSON.parse(utf8(b64(value.envelope))); } catch (e) { authFail(e.reason || 'INVALID_FORMAT'); }
  if (!isObject(envelope) || !Number.isInteger(envelope.suite)) authFail('INVALID_FORMAT');
  if (envelope.suite !== 1) authFail('UNSUPPORTED_ENVELOPE');
  if (Object.keys(envelope).sort().join(',') !== 'authTag,ciphertext,keyId,nonce,suite'
    || typeof envelope.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(envelope.keyId)) {
    authFail('INVALID_FORMAT');
  }
  return {
    keyId: envelope.keyId,
    nonce: b64(envelope.nonce, 12),
    tag: b64(envelope.authTag, 16),
    ciphertext: b64(envelope.ciphertext),
  };
}

function decryptEnvelope(envelope) {
  let payload;
  let key;
  let plaintext;
  try {
    try { payload = JSON.parse(nativeStorage().loggerGet()); } catch (_) { authFail('RUNTIME_UNAVAILABLE'); }
    if (!isObject(payload) || payload.version !== 1) authFail('RUNTIME_UNAVAILABLE');
    let secret;
    try { secret = b64(payload.atRestSecretKey, 32); } catch (_) { authFail('RUNTIME_UNAVAILABLE'); }
    const empty = secret.every((b) => b === 0);
    secret.fill(0);
    if (empty) authFail('RUNTIME_UNAVAILABLE');
    key = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
    payload = null;
    if (crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) !== envelope.keyId) {
      authFail('KEY_MISMATCH');
    }
    const lp = (s) => {
      const bytes = Buffer.from(s, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, bytes]);
    };
    const aad = Buffer.concat([Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]),
      lp('WBEV1'), lp('sym-v1'), Buffer.from([0, 0, 0, 1]), lp(envelope.keyId), Buffer.from([2, 0, 0])]);
    try {
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, envelope.nonce, { authTagLength: 16 });
      cipher.setAAD(aad);
      cipher.setAuthTag(envelope.tag);
      plaintext = Buffer.concat([cipher.update(envelope.ciphertext), cipher.final()]);
    } catch (_) { authFail('DECRYPT_FAILED'); }
    const token = utf8(plaintext);
    if (!token.length || token.length > TOKEN_LIMIT || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      authFail('INVALID_FORMAT');
    }
    return token;
  } finally {
    if (key) key.fill(0);
    if (plaintext) plaintext.fill(0);
  }
}

// ---------- 凭据校验 ----------
function validToken(token) {
  return (typeof token === 'string' && token.length > 0 && token.length <= TOKEN_LIMIT
    && /^[A-Za-z0-9._~+/-]+=*$/.test(token));
}

/** 解析 JWT 载荷（WorkBuddy token 是标准 JWT；非 JWT 返回 null） */
function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (b64.length % 4)) % 4;
    if (pad) b64 += '='.repeat(pad);
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return isObject(payload) ? payload : null;
  } catch (_) {
    return null;
  }
}

/**
 * token 过期信息。只取 exp 时间戳：payload 里还有手机号/邮箱等个人信息，
 * 绝不输出、绝不落盘。
 */
function tokenExpiryInfo(token) {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  const expMs = payload.exp * 1000;
  const daysLeft = (expMs - Date.now()) / 86400000;
  return {
    exp: new Date(expMs).toISOString(),
    expires_in_days: Math.round(daysLeft * 10) / 10,
    expired: daysLeft <= 0,
  };
}

function validateSession(session) {
  if (!isObject(session)) authFail('INVALID_FORMAT');
  for (const field of ['auth', 'account']) {
    if (session[field] === undefined || session[field] === null) authFail('MISSING_SESSION', 'NO_SESSION');
    if (!isObject(session[field])) authFail('INVALID_FORMAT');
  }
  const tok = session.auth.accessToken;
  if (tok === undefined || tok === null || tok === '' || session.account.uid === undefined
    || session.account.uid === null || session.account.uid === '') {
    authFail('MISSING_SESSION', 'NO_SESSION');
  }
  const endpoint = session.auth.endpoint;
  if (endpoint !== undefined && endpoint !== null && endpoint !== '') {
    if (typeof endpoint !== 'string' || /[\s\x00-\x1f\x7f]/.test(endpoint)) authFail('INVALID_FORMAT');
    let parsed;
    try { parsed = new URL(endpoint); } catch (_) { authFail('INVALID_FORMAT'); }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password
      || parsed.search || parsed.hash) {
      authFail('INVALID_FORMAT');
    }
  }
}

/** 区分明文 accessToken 与 sym-v1 加密信封 */
function tokenFormat(value) {
  if (typeof value === 'string') {
    if (!validToken(value)) authFail('INVALID_FORMAT');
    return 'plaintext';
  }
  if (!isObject(value)) authFail('INVALID_FORMAT');
  if (Object.keys(value).length !== 2 || !('$wbEncrypted' in value) || !('envelope' in value)
    || typeof value.$wbEncrypted !== 'number' || !Number.isInteger(value.$wbEncrypted)
    || value.$wbEncrypted !== 1) {
    authFail('UNSUPPORTED_ENVELOPE');
  }
  try {
    const encoded = value.envelope;
    if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > AUTH_INPUT_LIMIT - 1024) {
      throw new Error('bad envelope length');
    }
    const raw = Buffer.from(encoded, 'base64');
    if (raw.toString('base64') !== encoded) throw new Error('bad base64');
    const envelope = JSON.parse(raw.toString('utf8'));
    if (!isObject(envelope) || typeof envelope.suite !== 'number' || !Number.isInteger(envelope.suite)) {
      throw new Error('bad suite type');
    }
    if (envelope.suite !== 1) authFail('UNSUPPORTED_ENVELOPE');
    if (Object.keys(envelope).sort().join(',') !== 'authTag,ciphertext,keyId,nonce,suite') {
      throw new Error('bad envelope keys');
    }
    if (typeof envelope.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(envelope.keyId)) {
      throw new Error('bad keyId');
    }
    for (const [field, length] of [['nonce', 12], ['authTag', 16], ['ciphertext', null]]) {
      const data = envelope[field];
      if (typeof data !== 'string') throw new Error('bad field type');
      const decoded = Buffer.from(data, 'base64');
      if (decoded.toString('base64') !== data || (length !== null && decoded.length !== length)) {
        throw new Error('bad field b64');
      }
    }
    return 'sym-v1';
  } catch (e) {
    if (e instanceof AuthError) throw e;
    authFail('INVALID_FORMAT');
  }
}

// ---------- WorkBuddy 运行时发现 ----------
function macRuntime(bundle) {
  const plistPath = path.join(bundle, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return null;
  let name = 'WorkBuddy';
  try {
    // Info.plist 是 XML；只提取 CFBundleExecutable，避免引入 plist 解析依赖。
    const xml = fs.readFileSync(plistPath, 'utf8');
    const m = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
    if (m && m[1]) name = m[1].trim();
  } catch (_) { /* 用默认名 */ }
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  return path.join(bundle, 'Contents', 'MacOS', name);
}

// ---------- Windows 运行时发现 ----------
// 桌面端安装目录并不固定（可能在 D:/E: 等任意盘、或只有 versions/<版本>/ 里才有
// 真正的 Electron 可执行文件），所以除了常见路径，还会读注册表 InstallLocation，
// 并有限地扫几个盘符下的 <盘>:\WorkBuddy。
const WIN_RUNTIME_NAMES = ['WorkBuddy.exe', 'WorkBuddy-app.exe'];

function newestVersionDir(root) {
  try {
    const names = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((n) => /^\d+\.\d+\.\d+$/.test(n))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return names.length ? path.join(root, names[0]) : null;
  } catch (_) {
    return null;
  }
}

/** 从安装根目录展开可能的可执行文件路径（含 versions/<最新版本>/ 下的运行时） */
function exePathsFromRoot(root) {
  if (!root) return [];
  const out = [];
  // 安装根目录下的 WorkBuddy.exe 只是启动器（几百 KB），真正的 Electron 运行时
  // 一定在 versions/<版本>/ 下，且通常叫 WorkBuddy-app.exe —— 必须排在前面。
  const newest = newestVersionDir(path.join(root, 'versions'));
  if (newest) for (const name of ['WorkBuddy-app.exe', 'WorkBuddy.exe']) out.push(path.join(newest, name));
  for (const name of ['WorkBuddy-app.exe', 'WorkBuddy.exe']) out.push(path.join(root, name));
  return out;
}

function registryInstallRoots() {
  if (process.platform !== 'win32') return [];
  const keys = [
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const roots = [];
  for (const key of keys) {
    let text = '';
    try {
      text = execFileSync('reg', ['query', key, '/s'], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      });
    } catch (_) {
      continue;   // 该注册表键不存在或无权限，跳过
    }
    for (const block of text.split(/\r?\n(?=HKEY_)/)) {
      if (!/WorkBuddy/i.test(block)) continue;
      const m = /InstallLocation\s+REG_SZ\s+(.+)/i.exec(block);
      if (m && m[1].trim()) roots.push(m[1].trim());
    }
  }
  return Array.from(new Set(roots));
}

function driveLetterRoots() {
  const roots = [];
  for (const letter of ['C', 'D', 'E', 'F', 'G', 'H']) {
    const root = letter + ':\\WorkBuddy';
    try {
      if (!fs.statSync(root).isDirectory()) continue;
      roots.push(root);
    } catch (_) { /* 该盘不存在 */ }
  }
  return roots;
}

function findWorkbuddyRuntime() {
  const override = process.env.WORKBUDDY_EXE;
  if (override) {
    const p = path.resolve(override.replace(/^~(?=$|\/)/, os.homedir()));
    let ok = false;
    try { ok = fs.statSync(p).isFile(); } catch (_) { ok = false; }
    if (!ok || (process.platform !== 'win32' && !isExecutable(p))) {
      authFail('INVALID_RUNTIME_PATH');
    }
    return p;
  }
  const home = os.homedir();
  const candidates = [];
  const extendedRoots = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(...exePathsFromRoot(path.join(local, 'Programs', 'WorkBuddy')));
    candidates.push(...exePathsFromRoot(path.join(local, 'WorkBuddy')));
    for (const name of ['ProgramFiles', 'ProgramFiles(x86)']) {
      if (process.env[name]) candidates.push(...exePathsFromRoot(path.join(process.env[name], 'WorkBuddy')));
    }
    // 常见路径都没有时才去读注册表 / 扫盘（较慢，但一次性、且只在本机模式下发生）
    extendedRoots.push(...registryInstallRoots(), ...driveLetterRoots());
  } else if (process.platform === 'darwin') {
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      candidates.push(macRuntime(path.join(root, 'WorkBuddy.app')));
    }
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p) && (process.platform === 'win32' || isExecutable(p))) {
      return path.resolve(p);
    }
  }
  for (const root of extendedRoots) {
    for (const p of exePathsFromRoot(root)) {
      if (p && fs.existsSync(p)) return path.resolve(p);
    }
  }
  authFail('RUNTIME_NOT_FOUND');
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch (_) { return false; }
}

// ---------- 自重启：确保跑在 WorkBuddy Electron 二进制里（解密必需） ----------
// 返回 true 表示已交出控制权（父进程不应继续主流程）。
function ensureElectronRuntime() {
  if (process.versions.electron) return false;         // 已在 Electron 中
  if (nativeStorageAvailable()) return false;          // 绑定可用，直接跑
  if (process.env.WB_BUDDY_REEXEC) return false;       // 已重启过，避免死循环
  if (process.env.WORKBUDDY_TOKEN) return false;       // 云端模式用注入 token，不需要本机解密
  // 纯信息输出，无需（也不需要能启动）桌面端运行时
  if (['--version', '--runtime-path', '--help', '-h', 'help'].includes(process.argv[2])) return false;

  let exe = null;
  try { exe = findWorkbuddyRuntime(); } catch (_) { exe = null; }
  if (!exe) return false;   // 没有运行时：交给主流程报 RUNTIME_NOT_FOUND

  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) {
    const ku = k.toUpperCase();
    if (ku.startsWith('ELECTRON_') || ku.startsWith('NODE_') || ku.startsWith('WORKBUDDY_')) delete env[k];
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.WB_BUDDY_REEXEC = '1';

  let child;
  try {
    child = spawn(exe, [__filename].concat(process.argv.slice(2)), { env, stdio: 'inherit' });
  } catch (e) {
    const out = { result: 'ERROR', report: '无法启动 WorkBuddy 运行时：' + e.message, success: false };
    process.stdout.write(redact(JSON.stringify(out)) + '\n');
    process.exit(1);
  }
  child.on('error', (e) => {
    const out = { result: 'ERROR', report: '无法启动 WorkBuddy 运行时：' + e.message, success: false };
    process.stdout.write(redact(JSON.stringify(out)) + '\n');
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code === null ? 1 : code));
  return true;
}

// ---------- 会话读取 / 解密 ----------
function findAuthFile() {
  const override = process.env.WORKBUDDY_AUTH_FILE;
  if (override) return fs.existsSync(override) ? override : null;
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const candidates = [
    path.join(local, AUTH_BASENAME),
    path.join(home, 'Library', 'Application Support', AUTH_BASENAME),
    path.join(xdg, CLI_AUTH_BASENAME),
    path.join(home, '.config', AUTH_BASENAME),
    path.join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function loadSession(authFile) {
  let last = null;
  for (let i = 0; i < 3; i++) {
    try { return JSON.parse(fs.readFileSync(authFile, 'utf8')); } catch (e) {
      last = e;
      if (e && (e.code === 'EACCES' || e.code === 'EPERM')) { sleepSync(2.0); continue; }
      throw e;
    }
  }
  throw last;
}

// 读取期的短暂同步等待（仅在权限错误时使用，避免引入 async 复杂度）
function sleepSync(seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) { /* busy-wait，仅 2s 且罕见 */ }
}

function resolveSession(session) {
  validateSession(session);
  let token = session.auth.accessToken;
  if (tokenFormat(token) !== 'plaintext') {
    token = decryptEnvelope(decodeEnvelope(token));
  }
  _sensitive_values.add(token);
  return Object.assign({}, session, { auth: Object.assign({}, session.auth, { accessToken: token }) });
}

function buildHeaders(session) {
  validateSession(session);
  const auth = session.auth || {};
  const account = session.account || {};
  const token = auth.accessToken;
  const uid = account.uid;
  if (!validToken(token)) authFail('INVALID_FORMAT');
  const headers = {
    Accept: 'application/json',
    Authorization: 'Bearer ' + token,   // token 只进请求头，绝不记录/打印
    'Content-Type': 'application/json',
    'X-User-Id': uid,
    'User-Agent': 'WorkBuddy',
  };
  if (account.enterpriseId) {
    headers['X-Enterprise-Id'] = account.enterpriseId;
    headers['X-Tenant-Id'] = account.enterpriseId;
  }
  if (auth.domain) headers['X-Domain'] = auth.domain;
  return headers;
}

// ---------- HTTP ----------
async function httpRequest(url, headers, method, payload, timeoutSec) {
  const body = (payload === undefined || payload === null) ? undefined : JSON.stringify(payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutSec) * 1000);
  try {
    const resp = await fetch(url, { method, headers, body, signal: controller.signal });
    const raw = await resp.text();
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) { parsed = { raw: raw.slice(0, 500) }; }
    return [resp.status, parsed];
  } catch (e) {
    const msg = (e && e.name === 'AbortError') ? 'timeout' : String(e && e.message ? e.message : e);
    return [CODE_NO_NETWORK, { error: msg }];
  } finally {
    clearTimeout(timer);
  }
}

function retryDelays(code) {
  if (code === CODE_NO_NETWORK) return NETWORK_RETRY_DELAYS;
  if (code >= 500) return SERVER_RETRY_DELAYS;
  return [];
}

async function requestWithRetry(url, headers, method, payload, retry) {
  if (budgetLeft() <= 1) return [CODE_BUDGET_OUT, { error: '已达本次运行时间预算，跳过剩余请求' }];
  let [code, body] = await httpRequest(url, headers, method, payload,
    Math.max(1, Math.min(REQUEST_TIMEOUT, budgetLeft())));
  if (!retry) return [code, body];
  const attempts = new Map();
  for (;;) {
    const delays = retryDelays(code);
    if (!delays.length) return [code, body];
    const key = delays.join(',');
    const used = attempts.get(key) || 0;
    if (used >= delays.length) return [code, body];
    const delay = delays[used];
    attempts.set(key, used + 1);
    if (budgetLeft() <= delay + REQUEST_TIMEOUT) return [code, body];
    await sleep(delay * 1000);
    [code, body] = await httpRequest(url, headers, method, payload,
      Math.max(1, Math.min(REQUEST_TIMEOUT, budgetLeft())));
  }
}

/** POST 默认不重试：写操作若在服务端处理完成后才超时，重试会重复提交。 */
function post(url, headers, payload, retry) {
  return requestWithRetry(url, headers, 'POST', payload, retry === true);
}
function get(url, headers) {
  return requestWithRetry(url, headers, 'GET', null, true);
}

// ---------- 小工具 ----------
function dig(obj, key) {
  if (isObject(obj)) {
    if (key in obj && obj[key] !== null && obj[key] !== undefined) return obj[key];
    for (const k of ['data', 'result', 'resp', 'response']) {
      if (k in obj && isObject(obj[k])) {
        const r = dig(obj[k], key);
        if (r !== null && r !== undefined) return r;
      }
    }
  }
  return null;
}

function asInt(v, dflt) {
  const d = dflt === undefined ? 0 : dflt;
  if (v === null || v === undefined || v === '' || typeof v === 'boolean' && false) return d;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
}

function fmtCredit(v) {
  if (v === null || v === undefined || v === '') return v;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : v;
}

function httpLabel(code) {
  if (code === CODE_NO_NETWORK) return '网络不可达';
  if (code === CODE_BUDGET_OUT) return '时间预算耗尽';
  return 'HTTP ' + code;
}

function isAlreadyCheckedIn(cbody) {
  if (cbody === null || cbody === undefined) return true;
  if (isObject(cbody)) {
    const msg = cbody.msg || '';
    if (cbody.code === 10001 || String(msg).includes('已签')) return true;
  }
  return false;
}

function logStep(log, step, method, p, code, body) {
  log.push({ step, method, path: p, http: code, body });
}

function authFailure(code) {
  if (code === 401) {
    return { result: 'AUTH_REJECTED', http: code, needs_attention: true,
      report: '服务端拒绝认证（HTTP 401），请检查客户端登录状态' };
  }
  return { result: 'FORBIDDEN', http: code, needs_attention: true,
    report: '服务端拒绝此操作（HTTP 403），请检查账号权限或活动条件' };
}

function alreadyReport(status, via) {
  const todayCredit = dig(status, 'today_credit') || dig(status, 'daily_credit');
  const streakDays = dig(status, 'streak_days');
  const totalCredits = dig(status, 'total_credits');
  const inner = [];
  if (todayCredit !== null && todayCredit !== undefined) inner.push('今日 +' + fmtCredit(todayCredit));
  if (streakDays !== null && streakDays !== undefined) inner.push('连续 ' + streakDays + ' 天');
  if (totalCredits !== null && totalCredits !== undefined) inner.push('活动累计 ' + fmtCredit(totalCredits) + ' 积分');
  const prefix = via || '今日已签过';
  const report = inner.length ? prefix + '（' + inner.join('，') + '）' : prefix;
  return { result: 'ALREADY', report, today_credit: todayCredit,
    streak_days: streakDays, total_credits: totalCredits };
}

// ---------- 1) 签到：权威结论 ----------
async function runCheckin(headers, endpoint, log) {
  let [scode, sbody] = await post(endpoint + '/v2/billing/meter/checkin-activity-status', headers, null, true);
  logStep(log, '签到-查状态', 'POST', '/v2/billing/meter/checkin-activity-status', scode, sbody);

  if (scode === CODE_BUDGET_OUT) return [1, { result: 'TIMEOUT', report: '已达时间预算，签到跳过，下次自动重试' }];
  if (scode === CODE_NO_NETWORK) {
    return [1, { result: 'NETWORK', report: '网络不可达，签到跳过（' + (sbody.error || '') + '）' }];
  }
  if (scode === 401 || scode === 403) return [1, authFailure(scode)];
  if (!(scode >= 200 && scode < 300)) {
    return [1, { result: 'ERROR', report: '签到接口返回异常（HTTP ' + scode + '）', http: scode }];
  }

  const status = isObject(sbody) ? sbody : {};
  if (dig(status, 'active') === false) return [0, { result: 'INACTIVE', report: '签到活动未开启', active: false }];
  const tci = dig(status, 'today_checked_in');
  if (tci === true || tci === 1) return [0, alreadyReport(status)];

  let [ccode, cbody] = await post(endpoint + '/v2/billing/meter/daily-checkin', headers, null, true);
  logStep(log, '签到-领取', 'POST', '/v2/billing/meter/daily-checkin', ccode, cbody);

  if (ccode === CODE_NO_NETWORK || ccode === CODE_BUDGET_OUT) {
    return [1, { result: ccode === CODE_NO_NETWORK ? 'NETWORK' : 'TIMEOUT',
      report: '领取请求未能送达，下次自动重试' }];
  }
  if (ccode === 401 || ccode === 403) return [1, authFailure(ccode)];
  if (isAlreadyCheckedIn(cbody)) return [0, alreadyReport(status, '今日已签过（服务端判定已领取）')];

  const credit = dig(cbody, 'credit');
  if (credit !== null && credit !== undefined) {
    const out = { result: 'CLAIMED', credit, report: '成功领取 ' + fmtCredit(credit) + ' 积分' };
    for (const key of ['streak_days', 'total_credits', 'is_streak_day', 'next_streak_day']) {
      out[key] = dig(status, key);
    }
    return [0, out];
  }
  if (isObject(cbody) && ('code' in cbody || 'msg' in cbody)) {
    return [1, { result: 'ERROR', http: ccode,
      report: '领取失败：' + (cbody.msg || ('code ' + cbody.code)) + '（HTTP ' + ccode + '）' }];
  }
  return [1, { result: 'UNKNOWN', http: ccode, report: '未识别的领取返回，请检查接口' }];
}

// ---------- 2) 派猫猫旅行 ----------
async function travelClaimArrived(headers, base, log) {
  const [scode, sbody] = await get(base + '/buddy/travel/status', headers);
  logStep(log, '旅行-查状态', 'GET', '/v2/activity/growth/buddy/travel/status', scode, sbody);
  if (scode === CODE_NO_NETWORK) return { ok: false, skip: true, note: '网络不可达，旅行跳过' };
  if (scode === CODE_BUDGET_OUT) return { ok: false, skip: true, note: '时间预算耗尽，旅行跳过' };
  if (scode === 401 || scode === 403) return { ok: false, auth: true, note: '认证/权限拒绝，旅行跳过' };
  if (!(scode >= 200 && scode < 300)) return { ok: false, note: '查旅行状态失败：' + httpLabel(scode) };

  const state = dig(sbody, 'state');
  const dailyLimit = Boolean(dig(sbody, 'daily_limit_reached'));
  const result = { state_after: state, daily_limit: dailyLimit, status_body: sbody, ok: true };

  if (state === 'arrived') {
    // 每次运行先「领取已到家的旅行奖励」，领取成功置 idle 后即可随机换猫派新趟。
    // 仅当自动领取失败时，才降级为「给领取入口让用户手动领」。
    const recordId = dig(sbody, 'record_id');
    const [ccode, cbody] = await post(base + '/buddy/travel/claim', headers, { record_id: recordId }, false);
    logStep(log, '旅行-领到家礼物', 'POST', '/v2/activity/growth/buddy/travel/claim', ccode, cbody);
    const reward = dig(cbody, 'reward_credit');
    if (ccode >= 200 && ccode < 300 && reward !== null && reward !== undefined) {
      const got = asInt(reward);
      Object.assign(result, { state_after: 'idle', claimed_credit: got, note: '领到旅行礼物 +' + fmtCredit(got) + ' 积分；无需等到第二天，现在就可随机换猫派新趟' });
    } else {
      const msg = isObject(cbody) ? (cbody.msg || '') : '';
      // 领取返回非预期（HTTP 非 2xx / 业务报错 / 缺 reward_credit）≠ 真失败：
      // 最常见是「双领」——用户刚在客户端手动领过，服务端返回"已领取"类错误。
      // 此时奖励其实已入账。重新查一次旅行状态做仲裁：
      //   状态已离开 arrived → 奖励已入账，按幂等成功处理（可继续派新趟）；
      //   仍是 arrived → 才是真失败，降级为手动领取引导。
      const [vcode, vbody] = await get(base + '/buddy/travel/status', headers);
      logStep(log, '旅行-领取仲裁', 'GET', '/v2/activity/growth/buddy/travel/status', vcode, vbody);
      const vState = dig(vbody, 'state');
      if (vcode >= 200 && vcode < 300 && vState === 'idle') {
        Object.assign(result, {
          state_after: 'idle',
          note: '旅行奖励已领取（若你刚在客户端手动领过，以客户端为准）；现在就可随机换猫派新趟',
        });
      } else if (vcode >= 200 && vcode < 300 && vState === 'traveling') {
        Object.assign(result, { state_after: 'traveling', note: 'Buddy 旅行中；奖励到家后可随时领取（客户端手动领或让我自动领皆可）' });
      } else {
        // 真失败：不置 idle，避免覆盖未领取的奖励、也不会去派新趟；降级为手动领取引导
        const deeplink = dig(sbody, 'use_deeplink');
        const addr = (typeof deeplink === 'string' && deeplink.trim())
          ? deeplink.trim()
          : 'workbuddy://home?openBuddySwitcher=true（WorkBuddy → Buddy 加油站）';
        Object.assign(result, {
          ok: false,
          manual_claim: true,
          claim_address: addr,
          note: '自动领取失败（' + (msg || httpLabel(ccode)) + '）。奖励可随时在客户端手动领取（不依赖脚本、不必等第二天），领取入口：' + addr
            + '；领取后随时再运行一次即可随机换猫派新趟',
        });
      }
    }
  } else if (state === 'traveling') {
    const loc = dig(sbody, 'location') || {};
    result.note = 'Buddy 旅行中（' + (loc.name != null ? loc.name : '?') + '）；奖励到家后可随时领取'
      + '（客户端手动领或让我自动领皆可），领完即可随机换猫派新趟';
  } else if (state === 'idle') {
    result.note = '旅行空闲，可派新趟';
  } else {
    result.note = '旅行状态：' + state;
  }
  return result;
}

// 随机挑一只已有猫猫设为当前（派新趟前换猫；任何失败都不影响派发）
async function randomBuddySwitch(headers, base, log) {
  try {
    const [lcode, lbody] = await get(base + '/buddy/list', headers);
    logStep(log, '猫猫-查列表', 'GET', '/v2/activity/growth/buddy/list', lcode, lbody);
    if (!(lcode >= 200 && lcode < 300)) return { name: null };
    const buddies = dig(lbody, 'buddies');
    if (!Array.isArray(buddies) || !buddies.length) return { name: null, noBuddy: true };
    const pool = buddies.filter(isObject);
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (!pick || pick.instance_id == null) return { name: null };
    const [rcode, rbody] = await post(base + '/buddy/switch', headers, { instance_id: pick.instance_id }, false);
    logStep(log, '猫猫-随机切换', 'POST', '/v2/activity/growth/buddy/switch', rcode, rbody);
    if (!(rcode >= 200 && rcode < 300)) return { name: null };
    return { name: pick.name != null ? pick.name : 'Buddy', instance_id: pick.instance_id };
  } catch (_) {
    return { name: null };
  }
}

async function travelTryDispatch(headers, base, claim, log) {
  const state = claim.state_after;
  if (state === 'traveling') return { ok: true, note: '今日已派过，Buddy 在路上，跳过派发' };
  if (state === 'arrived') return { ok: true, note: '猫猫礼物未领取，请先手动领取（见领取入口），领取后再运行一次即可派新趟' };
  if (state !== 'idle') return { ok: true, note: '当前不可派（state=' + state + '）' };
  if (claim.daily_limit) return { ok: true, note: '今日旅行名额已用完，不派' };

  const [ccode, cbody] = await get(base + '/buddy/travel/config', headers);
  logStep(log, '旅行-查可派地点', 'GET', '/v2/activity/growth/buddy/travel/config', ccode, cbody);
  if (!(ccode >= 200 && ccode < 300)) return { ok: false, note: '查旅行配置失败：' + httpLabel(ccode) };
  const locs = dig(cbody, 'locations');
  if (!(Array.isArray(locs) && locs.length && isObject(locs[0]))) {
    return { ok: false, note: '旅行配置无可用地点' };
  }
  const loc = locs[0];

  // 派新趟前随机换一只已有猫猫（切换失败不影响本次派发）
  const rc = await randomBuddySwitch(headers, base, log);
  // 没有任何猫猫时，直接给出领取引导，不假装派发（避免误导日志）
  if (rc.noBuddy) {
    return {
      ok: true,
      noBuddy: true,
      note: '你当前还没有任何猫猫(Buddy)，无法派发旅行。请先到 WorkBuddy → Buddy 加油站 免费领养一只猫猫(活动常驻)，'
        + '领养后再次运行本助手即可自动派它去旅行、并自动领取到家的积分。',
    };
  }

  const [dcode, dbody] = await post(base + '/buddy/travel/depart', headers, { location_id: loc.id }, false);
  logStep(log, '旅行-派新一趟', 'POST', '/v2/activity/growth/buddy/travel/depart', dcode, dbody);
  if (dcode >= 200 && dcode < 300) {
    const dloc = dig(dbody, 'location') || {};
    const locName = dloc.name != null ? dloc.name : '?';
    const dur = dig(dbody, 'duration_hours') || (dloc.duration_hours != null ? dloc.duration_hours : '?');
    const who = rc.name ? rc.name + '（随机选中）' : 'Buddy';
    return { ok: true, dispatched: true, buddy: rc.name, note: '派 ' + who + ' 去' + locName + '（' + dur + ' 小时后回）' };
  }
  const msg = dig(dbody, 'msg') || '';
  return { ok: false, note: '派 Buddy 失败：' + (msg || httpLabel(dcode)) };
}

// ---------- doctor ----------
function probeRuntime() {
  nativeStorage();   // 绑定不可用会抛 RUNTIME_UNAVAILABLE
  if (!crypto.getCiphers().includes('aes-256-gcm')) authFail('RUNTIME_UNAVAILABLE');
  return process.versions.electron || 'unknown';
}

function runDoctor() {
  const authFile = findAuthFile();
  if (!authFile) return { result: 'NO_AUTH', report: '未找到登录凭据文件' };
  try {
    const session = loadSession(authFile);
    validateSession(session);
    const kind = tokenFormat(session.auth.accessToken);
    const out = { result: 'AUTH_READY', credential_file: authFile, credential_format: kind,
      report: '本地凭据格式有效（' + kind + '）；未联网' };
    if (kind === 'sym-v1') {
      const runtime = findWorkbuddyRuntime();
      const electronVersion = probeRuntime();
      out.runtime = runtime;
      out.electron_version = electronVersion;
      out.report = '已识别加密凭据，运行时具备解密能力（未取密钥、未联网）';
    }
    return out;
  } catch (e) {
    if (e instanceof AuthError) return e.output();
    return { result: 'ERROR', report: 'doctor 异常（' + e.name + '）' };
  }
}

// ---------- 主流程 ----------
function tokenAlerts(tokenInfo) {
  const alerts = [];
  if (tokenInfo && !tokenInfo.expired && tokenInfo.expires_in_days <= TOKEN_EXPIRY_WARN_DAYS) {
    alerts.push('WORKBUDDY_TOKEN 将在 ' + tokenInfo.expires_in_days + ' 天后过期（'
      + tokenInfo.exp + '），请尽快在本机运行 export 脚本刷新 GitHub secret');
  }
  if (tokenInfo && tokenInfo.expired) {
    alerts.push('WORKBUDDY_TOKEN 已过期（' + tokenInfo.exp + '），签到无法执行');
  }
  return alerts;
}

/**
 * 解析云端（WORKBUDDY_TOKEN）/ 本机（解密的登录态）两种传输会话。
 * 成功：{ ok:true, mode, headers, endpoint, tokenInfo }
 * 失败：{ ok:false, mode, tokenInfo, out }（out 为可直接输出的结果对象）
 */
function resolveTransport(log) {
  if (process.env.WORKBUDDY_TOKEN) {
    // —— 云端模式：使用注入的 token，不读取本机登录态 ——
    const token = String(process.env.WORKBUDDY_TOKEN);
    const ep = process.env.WORKBUDDY_ENDPOINT || DEFAULT_ENDPOINT;
    const uid = process.env.WORKBUDDY_UID || '';
    const enterpriseId = process.env.WORKBUDDY_ENTERPRISE_ID || '';
    const domain = process.env.WORKBUDDY_DOMAIN || '';
    const session = {
      auth: Object.assign({ accessToken: token, endpoint: ep }, domain ? { domain } : {}),
      account: Object.assign({ uid }, enterpriseId ? { enterpriseId } : {}),
    };
    _sensitive_values.add(token); // 兜底脱敏，任何意外输出都不会泄露明文 token
    const tokenInfo = tokenExpiryInfo(token);
    if (tokenInfo && tokenInfo.expired) {
      return {
        ok: false, mode: 'cloud', tokenInfo,
        out: {
          success: false, checkin_result: 'TOKEN_EXPIRED', needs_attention: true,
          report: 'WORKBUDDY_TOKEN 已于 ' + tokenInfo.exp + ' 过期，请在本机重新导出并更新 secret',
          checkin: {}, travel: { result: 'SKIPPED', report: 'token 过期，跳过' },
          token: tokenInfo, raw: log,
        },
      };
    }
    return { ok: true, mode: 'cloud', headers: buildHeaders(session), endpoint: ep, tokenInfo };
  }
  // —— 本机模式：读取解密后的本地登录态 ——
  const authFile = findAuthFile();
  if (!authFile) {
    return {
      ok: false, mode: 'local',
      out: { success: false, needs_attention: true,
        report: '未找到登录凭据文件，请先登录 WorkBuddy 客户端', raw: log },
    };
  }
  try {
    const session = resolveSession(loadSession(authFile));
    const tokenInfo = tokenExpiryInfo(session.auth.accessToken);
    if (tokenInfo && tokenInfo.expired) {
      return {
        ok: false, mode: 'local', tokenInfo,
        out: { success: false, checkin_result: 'TOKEN_EXPIRED', needs_attention: true,
          report: '本机登录态已过期（' + tokenInfo.exp + '），请重新登录 WorkBuddy 客户端',
          token: tokenInfo, raw: log },
      };
    }
    return {
      ok: true, mode: 'local',
      headers: buildHeaders(session),
      endpoint: session.auth.endpoint || DEFAULT_ENDPOINT,
      tokenInfo,
    };
  } catch (e) {
    const o = (e instanceof AuthError) ? e.output()
      : { result: 'AUTH_ERROR', report: String(e && e.message ? e.message : e) };
    o.success = false;
    o.needs_attention = true;
    return { ok: false, mode: 'local', out: o };
  }
}

async function run() {
  startBudget();
  const log = [];
  const transport = resolveTransport(log);
  const alerts = tokenAlerts(transport.tokenInfo);
  if (!transport.ok) {
    return Object.assign({ mode: transport.mode, alerts, token: transport.tokenInfo || null }, transport.out);
  }
  const { headers, endpoint } = transport;

  // ===== 第一步：签到（权威结论）=====
  const [ccode, checkout] = await runCheckin(headers, endpoint, log);
  const checkinResult = checkout.result;
  const success = (ccode === 0);   // 签到成功即算成功

  // ===== 第二步：派猫猫旅行（整体隔离，绝不影响上面的签到结论）=====
  let travel = { report: '未运行', result: 'SKIPPED' };
  if (!['NETWORK', 'TIMEOUT', 'AUTH_REJECTED', 'FORBIDDEN', 'NO_SESSION', 'AUTH_ERROR'].includes(checkinResult)) {
    try {
      const base = endpoint + '/v2/activity/growth';
      const claim = await travelClaimArrived(headers, base, log);
      const disp = await travelTryDispatch(headers, base, claim, log);
      travel = {
        claim: claim.note,
        dispatch: disp.note,
        claimed_credit: claim.claimed_credit,
        claim_address: claim.claim_address,
        noBuddy: Boolean(disp.noBuddy),
        result: claim.manual_claim ? 'NEED_CLAIM' : ((claim.ok && disp.ok) ? 'OK' : 'PARTIAL'),
      };
      if (claim.claimed_credit != null) travel.reward_credit = claim.claimed_credit;
      // 猫猫奖励积分显式进日志(与签到积分并列汇总一条)
      log.push({
        step: '积分汇总',
        checkin_credit: dig(checkout, 'today_credit'),
        travel_reward_credit: claim.claimed_credit != null ? claim.claimed_credit : 0,
      });
    } catch (e) {
      travel = { result: 'ERROR', report: '旅行模块异常（' + e.name + ': ' + e.message + '）' };
    }
  } else {
    travel = { result: checkinResult, report: '服务端不可达或认证未通过，旅行跳过' };
  }

  let travelReport = travel.report;
  if (!travelReport) {
    travelReport = [travel.claim, travel.dispatch].filter(Boolean).join('；');
  }

  let report = checkout.report || '';
  if (travel.claim || travel.dispatch) {
    report = (report ? report + '；' : '') + travelReport;
  }

  const daySignedIn = (checkinResult === 'CLAIMED' || checkinResult === 'ALREADY');
  if (!daySignedIn) alerts.push('今日签到未确认成功，请查看 report');
  if (travel.result === 'NEED_CLAIM') alerts.push('猫猫旅行奖励需要手动领取（见 travel.claim_address）');
  const tokenCritical = Boolean(transport.tokenInfo && !transport.tokenInfo.expired
    && transport.tokenInfo.expires_in_days <= TOKEN_EXPIRY_ALERT_DAYS);
  if (tokenCritical) alerts.push('token 剩余有效期不足 ' + TOKEN_EXPIRY_ALERT_DAYS + ' 天，请立即刷新 secret');
  return {
    mode: transport.mode,
    success,
    day_signed_in: daySignedIn,
    claimed_by_job: (checkinResult === 'CLAIMED'),
    checkin_result: checkinResult,
    report,
    checkin: checkout,
    travel,
    needs_attention: (!success) || (!daySignedIn) || tokenCritical
      || (travel.result === 'ERROR') || (travel.result === 'NEED_CLAIM'),
    alerts,
    token: transport.tokenInfo || null,
    raw: log,
  };
}

// ---------- 只读巡检（dry run）：只查状态，绝不领取 ----------
async function runStatus() {
  startBudget();
  const log = [];
  const transport = resolveTransport(log);
  const alerts = tokenAlerts(transport.tokenInfo);
  if (!transport.ok) {
    return Object.assign({ mode: transport.mode, alerts, token: transport.tokenInfo || null, result: 'STATUS_FAILED' }, transport.out);
  }
  const { headers, endpoint } = transport;

  let checkin = {};
  let statusCode = CODE_NO_NETWORK;
  try {
    const [code, sbody] = await post(endpoint + '/v2/billing/meter/checkin-activity-status', headers, null, true);
    statusCode = code;
    logStep(log, '巡检-查状态', 'POST', '/v2/billing/meter/checkin-activity-status', code, sbody);
    const status = isObject(sbody) ? sbody : {};
    checkin = {
      active: dig(status, 'active'),
      today_checked_in: dig(status, 'today_checked_in'),
      today_credit: dig(status, 'today_credit'),
      streak_days: dig(status, 'streak_days'),
      total_credits: dig(status, 'total_credits'),
    };
  } catch (e) {
    log.push({ step: '巡检-签到状态', error: e.name });
  }

  let travel = { result: 'UNKNOWN', report: '旅行状态未查询' };
  try {
    const base = endpoint + '/v2/activity/growth';
    const [tcode, tbody] = await get(base + '/buddy/travel/status', headers);
    const state = dig(tbody, 'state');
    travel = { result: (tcode >= 200 && tcode < 300) ? 'OK' : 'ERROR', http: tcode,
      state: isObject(state) ? state : state };
  } catch (e) {
    travel = { result: 'ERROR', report: '旅行状态查询失败（' + e.name + '）' };
  }

  const signed = (checkin.today_checked_in === true || checkin.today_checked_in === 1);
  const ok = (statusCode >= 200 && statusCode < 300);
  const report = ok
    ? ('只读巡检：今日' + (signed ? '已签到' : '尚未签到')
      + '（连续 ' + asInt(checkin.streak_days) + ' 天，累计 ' + asInt(checkin.total_credits) + ' 积分（活动发放累计，非账户余额）；本次未做任何领取')
    : ('只读巡检：签到状态查询失败（' + httpLabel(statusCode) + '）');
  return {
    mode: transport.mode,
    result: ok ? 'STATUS_OK' : 'STATUS_FAILED',
    success: ok,
    day_signed_in: signed,
    checkin,
    travel,
    needs_attention: (!signed) || (!ok),
    alerts,
    token: transport.tokenInfo || null,
    report,
    raw: log,
  };
}

// ---------- token 导出（仅本机、供刷新脚本注入 secret）----------
// 必须在 WorkBuddy Electron 二进制下运行（ELECTRON_RUN_AS_NODE=1），
// 才能调用原生存储解密本地登录态。只向 stdout 输出一行 {token,endpoint}，
// 由 export_token.sh 通过管道注入 gh secret，token 绝不写文件、绝不进日志。
function runExportToken() {
  const authFile = findAuthFile();
  if (!authFile) return { result: 'NO_AUTH', report: '未找到登录凭据文件，请先登录 WorkBuddy 客户端' };
  try {
    const session = resolveSession(loadSession(authFile));
    const token = session.auth.accessToken;
    const endpoint = session.auth.endpoint || DEFAULT_ENDPOINT;
    const uid = (session.account && session.account.uid) || '';
    const enterpriseId = (session.account && session.account.enterpriseId) || '';
    const domain = session.auth.domain || '';
    // 仅输出一行 JSON 到 stdout；由 export_token.sh 通过管道注入 gh secret
    process.stdout.write(JSON.stringify({ token, endpoint, uid, enterpriseId, domain }) + '\n');
    return { result: 'OK' };
  } catch (e) {
    if (e instanceof AuthError) return e.output();
    return { result: 'ERROR', report: '导出 token 失败（' + e.name + '）' };
  }
}

async function main() {
  const action = process.argv[2] || 'run';
  let out;
  let exportMode = false;
  try {
    if (action === '--help' || action === '-h' || action === 'help') {
      process.stdout.write(HELP + '\n');
      return 0;
    }
    if (action === '--doctor') out = runDoctor();
    else if (action === '--export-token') { exportMode = true; out = runExportToken(); }
    else if (action === '--status') out = await runStatus();
    else if (action === '--version') out = { result: 'OK', success: true, report: 'buddy_checkin.js ' + VERSION };
    else if (action === '--runtime-path') {
      // 只做路径探测，供 export_token.sh / export_token.ps1 复用同一套逻辑（不含任何凭据）
      const rt = findWorkbuddyRuntime();
      out = {
        result: 'OK', success: Boolean(rt), runtime: rt || '',
        report: rt ? '已探测到 WorkBuddy 运行时' : '未探测到 WorkBuddy 运行时',
      };
    }
    else if (action === 'run' || action === '') out = await run();
    else out = { result: 'ERROR', report: '未知命令：' + action };
  } catch (e) {
    if (e instanceof AuthError) {
      out = e.output();
      out.success = false;
    } else {
      out = { result: 'ERROR', report: '脚本运行异常（' + e.name + '）', success: false };
    }
  }
  if (exportMode) {
    // 成功时 token 已由 runExportToken 写入 stdout，这里不再打印；失败才打印脱敏错误
    if (out && out.result && out.result !== 'OK') {
      process.stdout.write(redact(JSON.stringify(out)) + '\n');
      return 1;
    }
    return 0;
  }
  if (out && typeof out === 'object' && !exportMode) {
    // 统一附带元信息，便于下游解析与排障（schema 变更只在主版本号变化时发生）
    out.schema = SCHEMA;
    out.script_version = VERSION;
    out.timestamp = new Date().toISOString();
  }
  // 脱敏后打印：token 从不进入输出，这里再兜底一次
  process.stdout.write(redact(JSON.stringify(out)) + '\n');
  return out && out.success ? 0 : 1;
}

// ---------- 入口 ----------
if (ensureElectronRuntime()) {
  // 已通过 WorkBuddy Electron 二进制重启本脚本，控制权已交出
} else {
  main().then((code) => { process.exitCode = code; }, (e) => {
    process.stdout.write(redact(JSON.stringify({ result: 'ERROR', report: '脚本运行异常（' + e.name + '）', success: false })) + '\n');
    process.exitCode = 1;
  });
}

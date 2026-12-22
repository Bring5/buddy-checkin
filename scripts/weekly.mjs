#!/usr/bin/env node
/**
 * weekly.mjs — 每周汇总上一周（周一 ~ 周日，北京时间）的签到结果，生成周报。
 *
 * 数据来源（两种模式）：
 *   1) GitHub Actions：用 GITHUB_TOKEN 读取仓库的 `checkin-result-<run_id>` artifacts
 *      （需要 `permissions: actions: read`），解压出里面的 result.json；
 *   2) 本机预览：`node scripts/weekly.mjs --dir <目录>`，递归读取该目录下的 result*.json。
 *
 * 用法：
 *   node scripts/weekly.mjs [--dir <目录>] [--week <周一日期 YYYY-MM-DD>] [--now <ISO 时间>] [--out <weekly.json>]
 *
 * 触发时机（写在 workflow 里，本脚本也自带判断）：
 *   - 定时任务：北京时间 周一 / 周二 / 周三 的运行才生成周报；周一那几次如果被 GitHub
 *     延迟、失败或漏发，周二 / 周三会自动补发；
 *   - workflow_dispatch 手动触发：总是生成并发送（可用来补发 / 预览上一周）。
 *   同一周只会成功发一封：发送后 workflow 会上传一个名为 `weekly-report-<weekStart>` 的
 *   标记 artifact，后续运行看到标记就直接跳过（手动触发不受标记限制，可强制重发）。
 *
 * 输出：写入 $GITHUB_OUTPUT（多行值用 `WB_WEEKLY_EOF` 定界符）、追加 $GITHUB_STEP_SUMMARY、
 * 打印到 stdout，并在当前目录写出 weekly.json（供 workflow 上传为周报 artifact）。
 * 与 report.mjs 一样：本脚本永不因异常而 exit 1 —— 出错也会降级成一份「周报生成失败」的
 * 可读周报并照常输出 weekly_ok=false，保证不会静默。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TZ = 'Asia/Shanghai';
const DAY_MS = 24 * 60 * 60 * 1000;
export const RESULT_PREFIX = 'checkin-result-';
export const MARKER_PREFIX = 'weekly-report-';
const SKIP_RESULTS = new Set(['STATUS_OK', 'STATUS_FAILED', 'AUTH_READY', 'NO_AUTH']);
const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const TOKEN_WARN_DAYS = 7;

const CHECKIN_LABEL = {
  CLAIMED: '✅ 本次打卡成功',
  ALREADY: '☑️ 今日积分已被领取',
  INACTIVE: 'ℹ️ 打卡活动未开启',
  NETWORK: '🌐 网络异常',
  TIMEOUT: '⏱️ 达到时间预算，跳过',
  AUTH_REJECTED: '🔑 登录态被服务端拒绝',
  FORBIDDEN: '🚫 权限不足',
  NO_SESSION: '👤 没有登录态',
  AUTH_ERROR: '🔑 登录态无效',
  TOKEN_EXPIRED: '⌛ WORKBUDDY_TOKEN 已过期',
  ERROR: '❌ 接口返回异常',
  UNKNOWN: '❔ 未识别的结果',
  SKIPPED: '⏭️ 已跳过',
};

const TRAVEL_LABEL = {
  OK: '✅ 正常',
  CLAIMED: '🎁 领到旅行奖励',
  SKIPPED: '⏭️ 跳过',
  NEED_CLAIM: '🎁 待领取',
  ERROR: '❌ 出错',
};

// ---------------------------------------------------------------- 日期工具

/** Date → 北京时间 YYYY-MM-DD */
export function ymdInTz(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 'unknown-date';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch (_) {
    return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

/** 'YYYY-MM-DD' + n 天 → 'YYYY-MM-DD'（纯日历运算，不受时区影响） */
export function addDays(ymd, n) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + n * DAY_MS;
  const dt = new Date(t);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** 'YYYY-MM-DD' 的星期：0=周日, 1=周一, … 6=周六 */
export function weekdayOf(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** 给定「今天」，返回上一周（已结束的最近一个周一 ~ 周日） */
export function computeWeek(todayYmd) {
  const daysSinceMonday = (weekdayOf(todayYmd) + 6) % 7;
  const currentMonday = addDays(todayYmd, -daysSinceMonday);
  const weekStart = addDays(currentMonday, -7);
  const weekEnd = addDays(weekStart, 6);
  return { weekStart, weekEnd };
}

/** 定时任务是否该生成周报：北京时间周一 / 周二 / 周三（后两天用于补发，靠标记去重） */
export function isWeeklyDue(todayYmd, { dispatch = false, local = false } = {}) {
  if (dispatch || local) return true;
  const dow = weekdayOf(todayYmd);
  return dow === 1 || dow === 2 || dow === 3;
}

function shortYmd(ymd, todayYmd) {
  const sameYear = String(ymd).slice(0, 4) === String(todayYmd).slice(0, 4);
  return sameYear ? String(ymd).slice(5) : String(ymd);
}

function rangeLabel(weekStart, weekEnd, todayYmd) {
  return `${shortYmd(weekStart, todayYmd)} ~ ${shortYmd(weekEnd, todayYmd)}`;
}

// ---------------------------------------------------------------- 解析工具

function num(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function creditText(v) {
  const n = num(v);
  if (n === null) return '—';
  return (Math.round(n * 100) / 100).toString();
}

function signedCredit(n) {
  const t = creditText(n);
  return t === '—' ? '—' : `+${t}`;
}

/** 从可能被日志前缀污染的文本里取出 JSON 对象 */
export function parseResultText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  if (start < 0) return null;
  try {
    const data = JSON.parse(trimmed.slice(start));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (_) { /* 继续尝试后面的 { */ }
  let idx = trimmed.lastIndexOf('{"');
  while (idx > start) {
    try {
      const data = JSON.parse(trimmed.slice(idx));
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch (_) { /* ignore */ }
    idx = trimmed.lastIndexOf('{"', idx - 1);
  }
  return null;
}

/** 把一份 result.json 归一化成周报需要的字段（兼容 1.1.0 之前的旧格式） */
export function normalizeRecord(data, fallbackDate) {
  if (!data || typeof data !== 'object') return null;
  const checkin = data.checkin && typeof data.checkin === 'object' ? data.checkin : {};
  const travel = data.travel && typeof data.travel === 'object' ? data.travel : {};
  const token = data.token && typeof data.token === 'object' ? data.token : {};
  const result = String(data.checkin_result || data.result || '').toUpperCase();
  const signed = data.day_signed_in === undefined
    ? (result === 'CLAIMED' || result === 'ALREADY')
    : (data.day_signed_in === true || data.day_signed_in === 1);
  let ts = data.timestamp ? new Date(data.timestamp) : null;
  if (!ts || Number.isNaN(ts.getTime())) ts = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime()) ? fallbackDate : new Date();
  const travelResult = String(travel.result || '').toUpperCase();
  return {
    timestamp: ts.getTime(),
    day: ymdInTz(ts),
    result,
    signed,
    claimedByJob: data.claimed_by_job === true || result === 'CLAIMED',
    credit: num(checkin.today_credit) !== null ? num(checkin.today_credit) : num(checkin.daily_credit),
    streak: num(checkin.streak_days),
    total: num(checkin.total_credits),
    travelResult,
    // 旅行奖励到账时 travel.result 仍是 OK，但会带 claimed_credit / reward_credit（如 +6）
    travelCredit: num(travel.claimed_credit) !== null ? num(travel.claimed_credit) : num(travel.reward_credit),
    travelState: String(travel.state || travel.state_after || ''),
    alerts: Array.isArray(data.alerts) ? data.alerts.map(String).filter((a) => a.trim()) : [],
    token: token && typeof token === 'object' ? token : null,
    mode: data.mode || '',
    scriptVersion: data.script_version || '',
  };
}

// ---------------------------------------------------------------- 汇总

/**
 * 汇总一周的记录。
 * @param {Array} records normalizeRecord 产出的记录（可包含本周之外的，会被忽略）
 * @param {string} weekStart 'YYYY-MM-DD'（周一）
 * @param {string} weekEnd   'YYYY-MM-DD'（周日）
 * @param {string} todayYmd  今天（北京时间 YYYY-MM-DD），用于格式化日期
 * @param {string} collectError 收集阶段的错误（可选）
 */
export function summarizeWeek(records, weekStart, weekEnd, todayYmd, collectError = '') {
  const inWeek = (records || []).filter((r) => r && r.day >= weekStart && r.day <= weekEnd);
  const sorted = inWeek.slice().sort((a, b) => a.timestamp - b.timestamp);
  const latest = sorted.length ? sorted[sorted.length - 1] : null;

  const days = [];
  for (let i = 0; i < 7; i++) {
    const day = addDays(weekStart, i);
    const recs = sorted.filter((r) => r.day === day);
    const signedRecs = recs.filter((r) => r.signed);
    // 代表记录：已签优先；同为已签取当天最后一条（连续天数最新）
    const chosen = signedRecs.length ? signedRecs[signedRecs.length - 1] : (recs.length ? recs[recs.length - 1] : null);
    const travelCredit = recs.reduce((acc, r) => acc + (r.travelCredit !== null ? r.travelCredit : 0), 0);
    days.push({
      day,
      weekday: WEEKDAY_CN[weekdayOf(day)],
      signed: Boolean(chosen && chosen.signed),
      claimedByJob: Boolean(chosen && chosen.claimedByJob),
      result: chosen ? chosen.result : '',
      recordCount: recs.length,
      credit: chosen && chosen.signed ? (chosen.credit !== null ? chosen.credit : 0) : 0,
      streak: chosen ? chosen.streak : null,
      travelResult: chosen ? chosen.travelResult : '',
      travelCredit,
      alerts: chosen ? chosen.alerts : [],
    });
  }

  const signedDays = days.filter((d) => d.signed);
  const missed = days.filter((d) => !d.signed);
  const claimedByJobDays = days.filter((d) => d.claimedByJob).length;
  const weeklyCredit = signedDays.reduce((acc, d) => acc + (d.credit || 0), 0);
  const travelCredit = days.reduce((acc, d) => acc + (d.travelCredit || 0), 0);

  // 连续天数：优先取最后一个「已签」日期的记录；若整周都没签，用最新一条记录兜底
  const lastSigned = signedDays.length ? signedDays[signedDays.length - 1] : null;
  const streakSource = lastSigned || latest;
  let streakDays = streakSource ? streakSource.streak : null;
  let streakAsOf = lastSigned ? lastSigned.day : null;
  if (streakDays === null && latest) {
    // 兜底：从最新记录向前数连续已签天数（仅当本周记录里能数出来时）
    let count = 0;
    for (let i = days.length - 1; i >= 0; i--) {
      if (days[i].signed) count++; else if (count > 0 || days[i].recordCount > 0) break;
    }
    if (count > 0) { streakDays = count; streakAsOf = lastSigned ? lastSigned.day : null; }
  }
  const totalCredits = latest ? latest.total : null;
  const token = latest && latest.token ? latest.token : null;

  const alerts = [];
  if (collectError) alerts.push(`收集签到结果时出错：${collectError}`);
  if (!sorted.length && !collectError) {
    alerts.push(`本周没有找到任何签到结果（${RESULT_PREFIX}* artifacts 为空：workflow 可能没运行，或 artifact 已过期被清理）`);
  }
  for (const d of missed) {
    if (d.recordCount === 0) {
      alerts.push(`${shortYmd(d.day, todayYmd)} ${d.weekday} 没有签到记录（workflow 未运行 / 失败 / artifact 已过期）`);
    } else {
      alerts.push(`${shortYmd(d.day, todayYmd)} ${d.weekday} 未签到成功（结果 ${d.result || 'UNKNOWN'}）`);
    }
  }
  if (token) {
    if (token.expired === true) {
      alerts.push(`WORKBUDDY_TOKEN 已过期（${token.exp || '未知时间'}），需要重新导出并更新 Secret`);
    } else if (typeof token.expires_in_days === 'number' && token.expires_in_days <= TOKEN_WARN_DAYS) {
      alerts.push(`WORKBUDDY_TOKEN 约 ${token.expires_in_days} 天后过期（${token.exp || '未知时间'}），请及时刷新 Secret`);
    }
  }

  return {
    week_start: weekStart,
    week_end: weekEnd,
    week_label: rangeLabel(weekStart, weekEnd, todayYmd),
    total_days: 7,
    signed_days: signedDays.length,
    missed_days: missed.length,
    missed_list: missed.map((d) => d.day),
    claimed_by_job_days: claimedByJobDays,
    weekly_credit: weeklyCredit,
    travel_credit: travelCredit,
    streak_days: streakDays,
    streak_as_of: streakAsOf,
    total_credits: totalCredits,
    token: token ? { exp: token.exp || '', expires_in_days: token.expires_in_days, expired: token.expired === true } : null,
    records: sorted.length,
    days,
    alerts,
    ok: missed.length === 0 && !collectError,
    generated_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- 周报文本

export function buildWeeklyReport(summary, todayYmd) {
  const { week_start: weekStart, week_end: weekEnd, week_label: label } = summary;
  const totalDays = summary.total_days;
  const signedDays = summary.signed_days;
  const missedDays = summary.missed_days;
  const alerts = summary.alerts || [];
  const missedShort = summary.missed_list.map((d) => shortYmd(d, todayYmd)).join('、');

  const dayStatus = (d) => {
    if (d.signed) return CHECKIN_LABEL[d.result] || d.result || '✅ 已签到';
    if (d.recordCount === 0) return '❌ 无记录';
    return `❌ 未签到（${d.result || 'UNKNOWN'}）`;
  };
  const travelText = (d) => {
    const base = TRAVEL_LABEL[d.travelResult] || (d.travelResult ? d.travelResult : '—');
    return d.travelCredit ? `${base}（今日已领 +${creditText(d.travelCredit)}）` : base;
  };

  const detailRows = summary.days.map((d) => [
    `${shortYmd(d.day, todayYmd)} ${d.weekday}`,
    dayStatus(d),
    d.signed && d.streak !== null ? `${d.streak} 天` : '—',
    d.signed ? signedCredit(d.credit) : '—',
    travelText(d),
  ]);
  const detailHeader = ['日期', '签到', '连续', '当日积分', '猫猫旅行'];
  const table = [detailHeader, ...detailRows].map((r) => `| ${r.join(' | ')} |`);
  table.splice(1, 0, `| ${detailHeader.map(() => '---').join(' | ')} |`);

  const streakText = summary.streak_days !== null && summary.streak_days !== undefined
    ? `${summary.streak_days} 天${summary.streak_as_of ? `（截至 ${shortYmd(summary.streak_as_of, todayYmd)}）` : ''}`
    : '—';
  const tokenText = summary.token && summary.token.exp
    ? `${summary.token.expires_in_days} 天后到期（${summary.token.exp}）`
    : '未提供 token 过期信息';
  const missedText = missedDays ? `${missedDays} 天（${missedShort}）` : '无';

  const icon = missedDays ? '⚠️' : '✅';
  const subject = `[WorkBuddy] 周报 ${label} ${icon} ${signedDays}/${totalDays} 天已签 · +${creditText(summary.weekly_credit)} 积分`
    + `${missedDays ? ` · 漏签 ${missedDays} 天` : ''}${alerts.length ? '（有待处理告警）' : ''}`;

  const alertLines = alerts.length ? alerts.map((a) => `- ${a}`) : ['无'];

  const summaryBullets = [
    `- **已签到**：${signedDays} / ${totalDays} 天`,
    `- **漏签**：${missedText}`,
    `- **本周签到积分**：${signedCredit(summary.weekly_credit)}`,
    `- **猫猫旅行奖励**：${summary.travel_credit ? `+${creditText(summary.travel_credit)}` : '0'}`,
    `- **连续签到**：${streakText}`,
    `- **活动累计积分**：${creditText(summary.total_credits)}（签到累计发放，非账户余额）`,
    `- **登录态**：${tokenText}`,
  ];

  const digestLines = [
    `## WorkBuddy 签到周报 · ${label}`,
    '',
    ...summaryBullets,
    '',
    `### 每日明细（${shortYmd(weekStart, todayYmd)} ~ ${shortYmd(weekEnd, todayYmd)}）`,
    '',
    ...table,
    '',
    `### 告警${alerts.length ? `（${alerts.length}）` : ''}`,
    '',
    ...alertLines,
  ];
  const digest = digestLines.join('\n');

  const mailMarkdown = [
    `**WorkBuddy 签到周报 · ${label}**`,
    '',
    ...summaryBullets,
    '',
    '**每日明细**',
    '',
    ...table,
    '',
    alerts.length ? `**告警**\n\n${alertLines.join('\n')}` : '',
    '> 数据来自每天运行时上传的 `checkin-result-*` artifacts（保留 30 天）；「活动累计积分」是活动页显示的签到累计发放值，不等于账户可用余额。',
  ].filter((l) => l !== '').join('\n');

  const notifyPayload = JSON.stringify({
    event: 'workbuddy-weekly',
    week_start: weekStart,
    week_end: weekEnd,
    ok: summary.ok,
    signed_days: signedDays,
    missed_days: missedDays,
    total_days: totalDays,
    weekly_credit: summary.weekly_credit,
    travel_credit: summary.travel_credit,
    streak_days: summary.streak_days,
    total_credits: summary.total_credits,
    alerts,
    title: subject,
    text: mailMarkdown,
  });

  return { subject, digest, mailMarkdown, notifyPayload };
}

// ---------------------------------------------------------------- GitHub artifacts

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'buddy-checkin-weekly',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, headers, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    let retryable = true;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      if (res.ok) return await res.json();
      const body = (await res.text()).slice(0, 200);
      lastErr = new Error(`GitHub API HTTP ${res.status}${body ? `：${body}` : ''}`);
      // 4xx（除 403/429 限流）重试也没用，直接抛
      if (res.status >= 400 && res.status < 500 && res.status !== 403 && res.status !== 429) retryable = false;
    } catch (e) {
      lastErr = e;
    }
    if (!retryable) throw lastErr;
    if (i < tries - 1) await sleep([2000, 5000, 10000][Math.min(i, 2)]);
  }
  throw lastErr;
}

async function listArtifacts(repo, token) {
  const headers = ghHeaders(token);
  const all = [];
  for (let page = 1; page <= 30; page++) {
    const data = await fetchJson(`https://api.github.com/repos/${repo}/actions/artifacts?per_page=100&page=${page}`, headers);
    const items = Array.isArray(data.artifacts) ? data.artifacts : [];
    all.push(...items);
    if (items.length < 100 || all.length >= (data.total_count || 0)) break;
  }
  return all;
}

function extractZip(zipPath, outDir) {
  const attempts = [
    ['unzip', ['-o', '-q', zipPath, '-d', outDir]],
    ['tar', ['-xf', zipPath, '-C', outDir]],
  ];
  const errs = [];
  for (const [cmd, args] of attempts) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore' });
      return;
    } catch (e) {
      errs.push(`${cmd}: ${e.message}`);
    }
  }
  throw new Error(`解压 ${path.basename(zipPath)} 失败（${errs.join('; ')}）`);
}

function findFile(dir, name) {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name === name) return full;
    }
  }
  return null;
}

async function downloadArtifactResult(artifact, token, tmpDir) {
  const res = await fetch(artifact.archive_download_url, {
    headers: ghHeaders(token), redirect: 'follow', signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`下载 artifact ${artifact.name} 失败：HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const zipPath = path.join(tmpDir, `${artifact.id}.zip`);
  fs.writeFileSync(zipPath, buf);
  const outDir = path.join(tmpDir, String(artifact.id));
  fs.mkdirSync(outDir, { recursive: true });
  extractZip(zipPath, outDir);
  const file = findFile(outDir, 'result.json');
  if (!file) throw new Error(`artifact ${artifact.name} 里没有 result.json`);
  return fs.readFileSync(file, 'utf8');
}

function collectFromDir(dir, weekStart, weekEnd) {
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.git') walk(full); }
      else if (/\.json$/i.test(ent.name) && !/^weekly.*\.json$/i.test(ent.name)) files.push(full);
    }
  };
  walk(dir);
  const records = [];
  const errors = [];
  let skipped = 0;
  for (const f of files.sort()) {
    try {
      const data = parseResultText(fs.readFileSync(f, 'utf8'));
      if (!data) { skipped++; continue; }
      const st = fs.statSync(f);
      const r = normalizeRecord(data, data.timestamp ? new Date(data.timestamp) : st.mtime);
      if (!r || SKIP_RESULTS.has(r.result) || r.result === 'OK') { skipped++; continue; }
      if (r.day >= weekStart && r.day <= weekEnd) records.push(r);
    } catch (e) {
      errors.push(`${path.basename(f)}: ${e.message}`);
    }
  }
  return {
    artifacts: [], records,
    collectError: errors.length ? errors.slice(0, 3).join('；') : '',
    stats: { candidates: files.length, downloaded: records.length, skipped },
  };
}

// ---------------------------------------------------------------- 输出

function writeOutputFile(file, values) {
  if (!file) return;
  let buf = '';
  const delimiter = 'WB_WEEKLY_EOF';
  for (const [key, value] of Object.entries(values)) {
    const str = value === undefined || value === null ? '' : String(value);
    if (str.includes('\n')) buf += `${key}<<${delimiter}\n${str}\n${delimiter}\n`;
    else buf += `${key}=${str.replace(/[\r\n]+/g, ' ')}\n`;
  }
  fs.appendFileSync(file, buf, 'utf8');
}

function parseArgs(argv) {
  const args = { dir: '', week: '', now: '', out: 'weekly.json' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') args.dir = argv[++i] || '';
    else if (a === '--week') args.week = argv[++i] || '';
    else if (a === '--now') args.now = argv[++i] || '';
    else if (a === '--out') args.out = argv[++i] || '';
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

const HELP_TEXT = `weekly.mjs — 生成 WorkBuddy 签到周报（上一周 周一 ~ 周日，北京时间）

用法：node scripts/weekly.mjs [选项]
  --dir <目录>       从本机目录递归读取 result*.json（预览/测试用，不发任何请求）
  --week <日期>      指定要汇总的那一周的周一（YYYY-MM-DD，默认：上一周）
  --now <ISO 时间>   覆盖「现在」（测试用）
  --out <文件>       周报 JSON 输出路径（默认 weekly.json）
  --help, -h         显示本帮助

在 GitHub Actions 里运行时从 GITHUB_TOKEN + GITHUB_REPOSITORY 读取 checkin-result-* artifacts。
`;

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  const now = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`--now 不是合法时间：${args.now}`);
  const todayYmd = ymdInTz(now);
  const isActions = Boolean(process.env.GITHUB_ACTIONS);
  const dispatch = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const localMode = Boolean(args.dir);
  const { weekStart, weekEnd } = args.week ? { weekStart: args.week, weekEnd: addDays(args.week, 6) } : computeWeek(todayYmd);
  const markerName = MARKER_PREFIX + weekStart;

  const baseOut = {
    weekly_due: 'false', week_start: weekStart, week_end: weekEnd, week_label: rangeLabel(weekStart, weekEnd, todayYmd),
    weekly_ok: '', signed_days: '', missed_days: '', total_days: '7', weekly_credit: '', travel_credit: '',
    weekly_alert_count: '', weekly_subject: '', weekly_markdown: '', weekly_digest: '', weekly_notify_payload: '{}',
    weekly_marker_name: markerName, weekly_already_sent: 'false', weekly_collect_error: '',
  };

  const due = localMode || Boolean(args.week) || isWeeklyDue(todayYmd, { dispatch, local: !isActions });
  if (!due) {
    writeOutputFile(process.env.GITHUB_OUTPUT, baseOut);
    console.log(`[weekly] 今天（北京时间 ${todayYmd}，${WEEKDAY_CN[weekdayOf(todayYmd)]}）不是周报发送日（周一~周三），跳过。`);
    return 0;
  }

  let collected;
  let alreadySent = false;
  try {
    if (localMode) {
      collected = collectFromDir(args.dir, weekStart, weekEnd);
    } else {
      const repo = process.env.GITHUB_REPOSITORY || '';
      const token = process.env.GITHUB_TOKEN || '';
      if (!repo || !token) throw new Error('缺少 GITHUB_REPOSITORY 或 GITHUB_TOKEN，无法读取 artifacts（本地预览请用 --dir）');
      const listed = await listArtifacts(repo, token);
      alreadySent = !dispatch && listed.some((a) => a.name === markerName && !a.expired);
      if (alreadySent) {
        const out = Object.assign({}, baseOut, { weekly_due: 'true', weekly_already_sent: 'true', weekly_ok: 'true' });
        writeOutputFile(process.env.GITHUB_OUTPUT, out);
        console.log(`[weekly] 已找到标记 artifact「${markerName}」：${weekStart} ~ ${weekEnd} 的周报已经发送过，本次跳过（手动触发 workflow_dispatch 可强制重发）。`);
        return 0;
      }
      // 复用已列出的 artifacts，避免再请求一次列表
      collected = await collectFromGitHubWithList({ repo, token, weekStart, weekEnd, artifacts: listed });
    }
  } catch (e) {
    collected = { records: [], collectError: `收集签到结果失败：${e.message}`, stats: { candidates: 0, downloaded: 0, skipped: 0 } };
  }

  const summary = summarizeWeek(collected.records, weekStart, weekEnd, todayYmd, collected.collectError || '');
  const report = buildWeeklyReport(summary, todayYmd);

  const outputs = Object.assign({}, baseOut, {
    weekly_due: 'true',
    weekly_ok: summary.ok ? 'true' : 'false',
    signed_days: String(summary.signed_days),
    missed_days: String(summary.missed_days),
    total_days: String(summary.total_days),
    weekly_credit: creditText(summary.weekly_credit),
    travel_credit: creditText(summary.travel_credit),
    weekly_alert_count: String(summary.alerts.length),
    weekly_subject: report.subject,
    weekly_markdown: report.mailMarkdown,
    weekly_digest: report.digest,
    weekly_notify_payload: report.notifyPayload,
    weekly_already_sent: 'false',
    weekly_collect_error: collected.collectError || '',
  });

  try {
    writeOutputFile(process.env.GITHUB_OUTPUT, outputs);
  } catch (e) {
    console.error(`[weekly] 写 GITHUB_OUTPUT 失败：${e.message}`);
  }
  try {
    if (args.out) {
      const json = Object.assign({}, summary, { stats: collected.stats });
      fs.writeFileSync(args.out, JSON.stringify(json, null, 2) + '\n', 'utf8');
    }
  } catch (e) {
    console.error(`[weekly] 写 ${args.out} 失败：${e.message}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      const base = 'https://github.com/' + (process.env.GITHUB_REPOSITORY || '') + '/actions/runs/' + (process.env.GITHUB_RUN_ID || '');
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\n${report.digest}\n\n<sub>周报 · run：${base} · 生成于 ${new Date().toISOString()}</sub>\n`, 'utf8');
    } catch (e) {
      console.error(`[weekly] 写 GITHUB_STEP_SUMMARY 失败：${e.message}`);
    }
  }
  console.log(report.digest);
  console.log(`[weekly] 数据：候选 ${collected.stats.candidates} 个 artifact，解析 ${collected.stats.downloaded} 条，跳过 ${collected.stats.skipped} 条；本周有效记录 ${summary.records} 条。`);
  return 0;
}

/** 与 collectFromGitHub 相同，但复用已经拉取过的 artifacts 列表（省一次 API 调用） */
async function collectFromGitHubWithList({ token, weekStart, weekEnd, artifacts }) {
  const startMs = Date.parse(`${weekStart}T00:00:00+08:00`) - DAY_MS;
  const endMs = Date.parse(`${addDays(weekEnd, 1)}T00:00:00+08:00`) + DAY_MS;
  const candidates = artifacts
    .filter((a) => typeof a.name === 'string' && a.name.startsWith(RESULT_PREFIX) && !a.expired)
    .filter((a) => {
      const t = Date.parse(a.created_at);
      return Number.isFinite(t) && t >= startMs && t < endMs;
    })
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-weekly-'));
  const records = [];
  const errors = [];
  let downloaded = 0;
  let skipped = 0;
  try {
    for (const a of candidates) {
      try {
        const text = await downloadArtifactResult(a, token, tmpDir);
        const data = parseResultText(text);
        if (!data) { skipped++; continue; }
        const r = normalizeRecord(data, new Date(a.created_at));
        if (!r) { skipped++; continue; }
        if (SKIP_RESULTS.has(r.result) || r.result === 'OK') { skipped++; continue; }
        downloaded++;
        if (r.day >= weekStart && r.day <= weekEnd) records.push(r);
      } catch (e) {
        errors.push(`${a.name}: ${e.message}`);
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  return {
    artifacts, records,
    collectError: errors.length ? errors.slice(0, 3).join('；') + (errors.length > 3 ? ` 等 ${errors.length} 个` : '') : '',
    stats: { candidates: candidates.length, downloaded, skipped },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((code) => { process.exitCode = code || 0; })
    .catch((e) => {
      // 连兜底都失败：仍写一份「周报生成失败」的输出，绝不静默
      try {
        const msg = `周报生成异常：${e && e.message ? e.message : e}`;
        const values = {
          weekly_due: 'true', weekly_ok: 'false', weekly_subject: '[WorkBuddy] 周报生成失败，需要处理',
          weekly_markdown: `**WorkBuddy 签到周报生成失败**\n\n\`\`\`\n${msg}\n\`\`\``,
          weekly_digest: `## WorkBuddy 签到周报生成失败\n\n\`\`\`\n${msg}\n\`\`\``,
          weekly_notify_payload: JSON.stringify({ event: 'workbuddy-weekly', ok: false, alerts: [msg], title: '[WorkBuddy] 周报生成失败，需要处理', text: msg }),
          weekly_already_sent: 'false', weekly_collect_error: msg, weekly_alert_count: '1',
        };
        writeOutputFile(process.env.GITHUB_OUTPUT, values);
        const outArg = parseArgs(process.argv.slice(2)).out;
        if (outArg) fs.writeFileSync(outArg, JSON.stringify({ ok: false, alerts: [msg], generated_at: new Date().toISOString() }, null, 2) + '\n', 'utf8');
        console.error(values.weekly_digest);
      } catch (_) { /* ignore */ }
      process.exitCode = 0;
    });
}

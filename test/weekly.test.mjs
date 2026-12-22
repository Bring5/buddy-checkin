#!/usr/bin/env node
/**
 * 周报层测试：校验 scripts/weekly.mjs 的日期计算、汇总逻辑，以及 --dir 端到端输出。
 * 不依赖任何测试框架（保持零依赖），失败时以非零码退出。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeWeek, isWeeklyDue, normalizeRecord, summarizeWeek, buildWeeklyReport, ymdInTz, addDays,
} from '../scripts/weekly.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const weeklyScript = path.join(repoRoot, 'scripts', 'weekly.mjs');
const fixtures = path.join(here, 'fixtures');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else { failures += 1; console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- 1. 日期计算
eq('computeWeek 周二(2026-12-22) → 12-14~12-20', computeWeek('2026-12-22'), { weekStart: '2026-12-14', weekEnd: '2026-12-20' });
eq('computeWeek 周一(2026-12-21) → 12-14~12-20', computeWeek('2026-12-21'), { weekStart: '2026-12-14', weekEnd: '2026-12-20' });
eq('computeWeek 周日(2026-12-27) → 12-14~12-20', computeWeek('2026-12-27'), { weekStart: '2026-12-14', weekEnd: '2026-12-20' });
eq('computeWeek 下一个周一(2026-12-28) → 12-21~12-27', computeWeek('2026-12-28'), { weekStart: '2026-12-21', weekEnd: '2026-12-27' });
eq('computeWeek 跨年(2027-01-04) → 2026-12-28~2027-01-03', computeWeek('2027-01-04'), { weekStart: '2026-12-28', weekEnd: '2027-01-03' });
eq('addDays 跨年', addDays('2026-12-28', 6), '2027-01-03');
eq('ymdInTz UTC 20:00 → 北京次日', ymdInTz(new Date('2026-12-20T20:00:00Z')), '2026-12-21');

// ---------------------------------------------------------------- 2. 触发时机
check('周一 定时 → 发周报', isWeeklyDue('2026-12-21') === true);
check('周二 定时 → 补发窗口', isWeeklyDue('2026-12-22') === true);
check('周三 定时 → 补发窗口', isWeeklyDue('2026-12-23') === true);
check('周四 定时 → 不发', isWeeklyDue('2026-12-24') === false);
check('周日 定时 → 不发', isWeeklyDue('2026-12-27') === false);
check('周四 手动 dispatch → 发', isWeeklyDue('2026-12-24', { dispatch: true }) === true);

// ---------------------------------------------------------------- 3. 汇总逻辑
function rec(day, timeUtc, extra) {
  return normalizeRecord(Object.assign({
    timestamp: `${day}T${timeUtc}`, mode: 'cloud', script_version: '1.1.1',
    token: { exp: '2027-01-11T07:11:37.000Z', expires_in_days: 20, expired: false },
  }, extra));
}
const claimed = (streak, total, travel) => rec('2026-12-15', '01:30:00Z', {
  success: true, day_signed_in: true, claimed_by_job: true, checkin_result: 'CLAIMED',
  checkin: { today_credit: 100, streak_days: streak, total_credits: total },
  travel: travel || { result: 'OK', state: 'traveling' }, alerts: [],
});
const already = (day, streak, total) => rec(day, '03:40:00Z', {
  success: true, day_signed_in: true, claimed_by_job: false, checkin_result: 'ALREADY',
  checkin: { today_credit: 100, streak_days: streak, total_credits: total },
  travel: { result: 'OK', state: 'out' }, alerts: [],
});

const weekRecords = [
  claimed(54, 5400, { result: 'CLAIMED', state: 'arrived', claimed_credit: 8 }),
  // 真实数据里：旅行奖励到账时 result 仍是 OK，只多一个 claimed_credit / reward_credit
  rec('2026-12-15', '05:10:00Z', {
    success: true, day_signed_in: true, claimed_by_job: false, checkin_result: 'ALREADY',
    checkin: { today_credit: 100, streak_days: 54, total_credits: 5400 },
    travel: { result: 'OK', claimed_credit: 6, reward_credit: 6 }, alerts: [],
  }),
  already('2026-12-15', 54, 5400),
  rec('2026-12-16', '02:00:00Z', {
    success: false, day_signed_in: false, checkin_result: 'AUTH_REJECTED', checkin: {}, travel: { result: 'SKIPPED' }, alerts: ['登录态被服务端拒绝'],
  }),
  already('2026-12-17', 55, 5500),
  already('2026-12-18', 56, 5600),
  already('2026-12-19', 57, 5700),
  already('2026-12-20', 58, 5800),
  // 本周之外，应被忽略
  already('2026-12-13', 53, 5300),
  already('2026-12-21', 59, 5900),
];
const s = summarizeWeek(weekRecords, '2026-12-14', '2026-12-20', '2026-12-22');
eq('漏签天数', s.missed_days, 2);
eq('已签天数', s.signed_days, 5);
eq('本周签到积分', s.weekly_credit, 500);
eq('旅行奖励积分（CLAIMED + OK 带 claimed_credit 都计入）', s.travel_credit, 14);
eq('连续天数取最后一个已签日', s.streak_days, 58);
eq('连续天数截至日期', s.streak_as_of, '2026-12-20');
eq('活动累计积分取最新记录', s.total_credits, 5800);
eq('漏签列表', s.missed_list, ['2026-12-14', '2026-12-16']);
check('ok=false（有漏签）', s.ok === false);
check('告警包含无记录日', s.alerts.some((a) => a.includes('12-14 周一 没有签到记录')), JSON.stringify(s.alerts));
check('告警包含未签到成功日', s.alerts.some((a) => a.includes('12-16 周三 未签到成功（结果 AUTH_REJECTED）')), JSON.stringify(s.alerts));
const rep = buildWeeklyReport(s, '2026-12-22');
check('主题含周范围与漏签', rep.subject.includes('周报 12-14 ~ 12-20') && rep.subject.includes('⚠️') && rep.subject.includes('5/7 天已签') && rep.subject.includes('漏签 2 天'), rep.subject);
check('主题含积分', rep.subject.includes('+500 积分'), rep.subject);
check('正文含每日明细表', rep.mailMarkdown.includes('| 日期 | 签到 | 连续 | 当日积分 | 猫猫旅行 |'), rep.mailMarkdown.slice(0, 200));
check('正文含无记录行', rep.mailMarkdown.includes('| 12-14 周一 | ❌ 无记录 |'), rep.mailMarkdown);
check('正文含旅行奖励', rep.mailMarkdown.includes('今日已领 +14'), rep.mailMarkdown);
check('正文说明累计口径', rep.mailMarkdown.includes('非账户余额'), rep.mailMarkdown);
const payload = JSON.parse(rep.notifyPayload);
eq('webhook event', payload.event, 'workbuddy-weekly');
eq('webhook signed_days', payload.signed_days, 5);
eq('webhook missed_days', payload.missed_days, 2);
eq('webhook week_start', payload.week_start, '2026-12-14');

// 全勤周
const fullWeek = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']
  .map((d, i) => already(d, 50 + i, 5000 + i * 100));
const sf = summarizeWeek(fullWeek, '2026-12-14', '2026-12-20', '2026-12-22');
eq('全勤 signed_days', sf.signed_days, 7);
eq('全勤 missed_days', sf.missed_days, 0);
check('全勤 ok=true', sf.ok === true);
eq('全勤无告警', sf.alerts, []);
const repf = buildWeeklyReport(sf, '2026-12-22');
check('全勤主题 ✅ 7/7', repf.subject.includes('✅') && repf.subject.includes('7/7 天已签'), repf.subject);

// token 即将过期告警
const nearExpiry = fullWeek.map((r) => Object.assign({}, r, { token: { exp: '2026-12-28T00:00:00.000Z', expires_in_days: 5, expired: false } }));
const se = summarizeWeek(nearExpiry, '2026-12-14', '2026-12-20', '2026-12-22');
check('token 临期告警', se.alerts.some((a) => a.includes('WORKBUDDY_TOKEN 约 5 天后过期')), JSON.stringify(se.alerts));

// 旧格式（无 day_signed_in / 无 timestamp）兼容
const legacy = normalizeRecord(JSON.parse(fs.readFileSync(path.join(fixtures, 'result-legacy.json'), 'utf8')), new Date('2026-12-15T00:00:00Z'));
check('旧格式推断为已签', legacy && legacy.signed === true && legacy.result === 'ALREADY' && legacy.day === '2026-12-15', JSON.stringify(legacy));

// 空周
const empty = summarizeWeek([], '2026-12-14', '2026-12-20', '2026-12-22');
eq('空周 missed_days', empty.missed_days, 7);
check('空周 ok=false 且有提示', empty.ok === false && empty.alerts.some((a) => a.includes('本周没有找到任何签到结果')), JSON.stringify(empty.alerts));

// ---------------------------------------------------------------- 4. CLI 端到端（--dir）
function readOutputs(file) {
  const map = {};
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const single = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (single) { map[single[1]] = single[2]; continue; }
    const multi = /^([A-Za-z0-9_]+)<<(.+)$/.exec(line);
    if (multi) {
      const [, key, delimiter] = multi;
      const collected = [];
      i += 1;
      while (i < lines.length && lines[i] !== delimiter) { collected.push(lines[i]); i += 1; }
      map[key] = collected.join('\n');
    }
  }
  return map;
}

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-weekly-test-'));
  const dir = path.join(tmp, 'results');
  fs.mkdirSync(dir);
  // 被日志前缀污染的 CLAIMED
  const claimedText = fs.readFileSync(path.join(fixtures, 'result-claimed.json'), 'utf8');
  fs.writeFileSync(path.join(dir, 'a.json'), `2026-12-15T01:30:11.002Z ${claimedText}`);
  // 只读巡检结果（应被跳过）
  fs.writeFileSync(path.join(dir, 'dry.json'), JSON.stringify({ result: 'STATUS_OK', success: true, timestamp: '2026-12-15T05:00:00Z', day_signed_in: true, checkin: { streak_days: 55, total_credits: 5500 } }));
  // 旧格式 + 无 timestamp（用 mtime 归日）
  const legacyText = fs.readFileSync(path.join(fixtures, 'result-legacy.json'), 'utf8');
  fs.writeFileSync(path.join(dir, 'legacy.json'), legacyText);
  fs.utimesSync(path.join(dir, 'legacy.json'), new Date('2026-12-16T04:00:00Z'), new Date('2026-12-16T04:00:00Z'));
  // 上周之外的结果
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ success: true, day_signed_in: true, checkin_result: 'ALREADY', timestamp: '2026-12-08T03:00:00Z', checkin: { today_credit: 100, streak_days: 47, total_credits: 4700 }, travel: { result: 'OK' }, token: { exp: '2027-01-11T07:11:37.000Z', expires_in_days: 27, expired: false }, alerts: [] }));

  const outFile = path.join(tmp, 'output.txt');
  const summaryFile = path.join(tmp, 'summary.md');
  fs.writeFileSync(outFile, '');
  fs.writeFileSync(summaryFile, '');
  const outJson = path.join(tmp, 'weekly.json');
  let stdout = '';
  let exitErr = null;
  try {
    stdout = execFileSync(process.execPath, [weeklyScript, '--dir', dir, '--now', '2026-12-22T13:00:00Z', '--out', outJson], {
      env: { ...process.env, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: summaryFile, GITHUB_ACTIONS: '', GITHUB_REPOSITORY: 'test/test', GITHUB_RUN_ID: '1' },
      encoding: 'utf8',
    });
  } catch (e) { exitErr = e; }
  check('CLI --dir 退出码 0', !exitErr, exitErr && (exitErr.stderr || exitErr.message));
  const o = readOutputs(outFile);
  eq('CLI weekly_due', o.weekly_due, 'true');
  eq('CLI week_start', o.week_start, '2026-12-14');
  eq('CLI week_end', o.week_end, '2026-12-20');
  eq('CLI signed_days（巡检被跳过、旧结果被忽略）', o.signed_days, '2');
  eq('CLI missed_days', o.missed_days, '5');
  eq('CLI weekly_credit', o.weekly_credit, '200');
  eq('CLI weekly_ok', o.weekly_ok, 'false');
  eq('CLI weekly_already_sent', o.weekly_already_sent, 'false');
  eq('CLI weekly_marker_name', o.weekly_marker_name, 'weekly-report-2026-12-14');
  check('CLI 主题含 2/7', o.weekly_subject.includes('2/7 天已签'), o.weekly_subject);
  check('CLI 正文含每日明细', o.weekly_markdown.includes('每日明细') && o.weekly_markdown.includes('12-15 周二'), o.weekly_markdown.slice(0, 300));
  check('CLI notify_payload 可解析', (() => { try { return JSON.parse(o.weekly_notify_payload).event === 'workbuddy-weekly'; } catch (_) { return false; } })());
  check('CLI stdout 含标题', /WorkBuddy 签到周报 · 12-14 ~ 12-20/.test(stdout), stdout.slice(0, 200));
  check('CLI weekly.json 已写出', fs.existsSync(outJson) && JSON.parse(fs.readFileSync(outJson, 'utf8')).signed_days === 2);
  check('CLI 写入 STEP_SUMMARY', fs.readFileSync(summaryFile, 'utf8').includes('WorkBuddy 签到周报'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 5. 非发送日（Actions 定时、周四）应直接跳过
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-weekly-skip-'));
  const outFile = path.join(tmp, 'output.txt');
  fs.writeFileSync(outFile, '');
  let stdout = '';
  let exitErr = null;
  try {
    stdout = execFileSync(process.execPath, [weeklyScript, '--now', '2026-12-24T02:00:00Z', '--out', path.join(tmp, 'weekly.json')], {
      env: { ...process.env, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: '', GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule', GITHUB_REPOSITORY: 'test/test', GITHUB_TOKEN: 'x' },
      encoding: 'utf8',
    });
  } catch (e) { exitErr = e; }
  check('非发送日退出码 0', !exitErr, exitErr && (exitErr.stderr || exitErr.message));
  const o = readOutputs(outFile);
  eq('非发送日 weekly_due=false', o.weekly_due, 'false');
  check('非发送日不请求 GitHub（无报错提示）', !o.weekly_collect_error, o.weekly_collect_error);
  check('非发送日 stdout 说明跳过', /跳过/.test(stdout), stdout);
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');

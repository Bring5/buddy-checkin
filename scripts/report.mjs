#!/usr/bin/env node
/**
 * report.mjs — 把 buddy_checkin.js 的 result.json 转换成 GitHub Actions 需要的东西：
 *
 *   - 步骤输出（写入 $GITHUB_OUTPUT）：供后续「邮件 / webhook / 报表」步骤使用；
 *   - 运行摘要（追加到 $GITHUB_STEP_SUMMARY）：在 Actions 页面直接看结论；
 *   - 人类可读的 stdout 摘要（也便于本地调试）。
 *
 * 用法：node scripts/report.mjs [result.json]
 *
 * 设计原则：解析步骤自己绝不能失败。签到/通知是否要执行，由 signin-ok 之类的
 * 独立判断决定；这里任何读不到、解析不了、字段缺失的情况都降级成「告警 + 占位」，
 * 保证 100% 能产出一份可读的日报，而不是静默跳过后续通知。
 */

import fs from 'node:fs';

const RESULT_FILE = process.argv[2] || 'result.json';
const TZ = 'Asia/Shanghai';

const isTrue = (v) => v === true || v === 1;

function pick(obj, path) {
  let cur = obj;
  for (const key of String(path).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

function creditText(v) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return '—';
  return (Math.round(n * 100) / 100).toString();
}

function fmtDate(d) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch (_) {
    return 'unknown-date';
  }
}

/** 从可能被日志前缀污染的 result.json 里取出最后一个 JSON 对象 */
function loadResult(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return { data: null, error: `读取失败：${file} 不存在（脚本可能在 Node 层就崩溃了）` };
  }
  const trimmed = text.trim();
  if (!trimmed) return { data: null, error: '结果文件为空（脚本无输出，常见原因：Node 运行不起来 / 立即崩溃）' };
  const start = trimmed.indexOf('{');
  if (start < 0) {
    return { data: null, error: `结果文件里没有 JSON：${trimmed.slice(0, 300)}` };
  }
  try {
    return { data: JSON.parse(trimmed.slice(start)), error: null };
  } catch (e) {
    return { data: null, error: `JSON 解析失败：${e.message}；原文前 300 字符：${trimmed.slice(start, start + 300)}` };
  }
}

const CHECKIN_LABEL = {
  CLAIMED: '✅ 本次打卡成功',
  ALREADY: '☑️ 今日积分已被领取',
  INACTIVE: 'ℹ️ 打卡活动未开启',
  NETWORK: '🌐 网络异常，稍后重试',
  TIMEOUT: '⏱️ 达到时间预算，跳过',
  AUTH_REJECTED: '🔑 登录态被服务端拒绝',
  FORBIDDEN: '🚫 权限不足',
  NO_SESSION: '👤 运行环境里没有登录态',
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
  NEED_CLAIM: '🎁 已到达，奖励待领取',
  ERROR: '❌ 出错',
};

function buildReport(data, loadError) {
  const alerts = [];
  const now = new Date();
  const when = data && data.timestamp ? new Date(data.timestamp) : now;
  const day = fmtDate(Number.isNaN(when.getTime()) ? now : when);

  if (loadError) {
    return {
      digest: [
        `## WorkBuddy 打卡日报 · ${day}`,
        '',
        '⚠️ **本次没有拿到脚本结果**，请按下面的线索排查：',
        '',
        '```',
        loadError,
        '```',
        '',
        '> 常见原因：WORKBUDDY_TOKEN / WORKBUDDY_UID 没配、Node 版本过低、脚本被提前 kill。',
      ].join('\n'),
      mailMarkdown: `**WorkBuddy 打卡日报 · ${day}**\n\n⚠️ 本次没有拿到脚本结果。\n\n\`\`\`\n${loadError}\n\`\`\``,
      mailSubject: `[WorkBuddy] ${day} 打卡结果缺失，需要处理`,
      fields: {
        success: 'false',
        day_signed_in: 'false',
        claimed_by_job: 'false',
        checkin_result: 'NONE',
        needs_attention: 'true',
        alert_count: '1',
      },
      notifyPayload: JSON.stringify({
        event: 'workbuddy-checkin', date: day, success: false, day_signed_in: false,
        checkin_result: 'NONE', needs_attention: true,
        alerts: ['result.json 缺失或无法解析'], title: `[WorkBuddy] ${day} 打卡结果缺失，需要处理`,
        text: `**WorkBuddy 打卡日报 · ${day}**\n\n⚠️ 本次没有拿到脚本结果。\n\n\`\`\`\n${loadError}\n\`\`\``,
      }),
      alerts: ['result.json 缺失或无法解析'], needsAttention: true, success: false,
      daySignedIn: false, checkinLabel: '结果缺失', travelLabel: '—',
    };
  }

  const checkinResult = String(pick(data, 'checkin_result') || pick(data, 'result') || '').toUpperCase();
  const checkin = data.checkin && typeof data.checkin === 'object' ? data.checkin : {};
  const travel = data.travel && typeof data.travel === 'object' ? data.travel : {};
  const token = data.token && typeof data.token === 'object' ? data.token : {};

  const success = isTrue(data.success);
  // 兼容旧版输出：没有 day_signed_in 字段时，用 checkin_result 推断（ALREADY/CLAIMED 都说明今天已完成）
  const daySignedIn = data.day_signed_in === undefined
    ? (checkinResult === 'CLAIMED' || checkinResult === 'ALREADY')
    : isTrue(data.day_signed_in);
  const claimedByJob = isTrue(data.claimed_by_job);
  const needsAttention = isTrue(data.needs_attention);
  const checkinLabel = CHECKIN_LABEL[checkinResult] || checkinResult || '无结果';
  const travelLabel = TRAVEL_LABEL[String(travel.result || '').toUpperCase()] || String(travel.result || '—');

  for (const a of Array.isArray(data.alerts) ? data.alerts : []) alerts.push(String(a));
  if (!success) alerts.push(`脚本返回失败（${checkinResult || '无 checkin_result'}）`);
  if (!daySignedIn) alerts.push('今日签到未确认成功，请查看 Actions 日志');
  if (travel.result === 'NEED_CLAIM') alerts.push('猫猫旅行奖励需要手动领取');
  if (token.expired) alerts.push('WORKBUDDY_TOKEN 已过期，需要重新导出并更新 Secret');
  else if (typeof token.expires_in_days === 'number' && token.expires_in_days <= 3) {
    alerts.push(`WORKBUDDY_TOKEN 仅剩 ${token.expires_in_days} 天有效期，请尽快刷新`);
  }
  const finalAlerts = alerts.filter((a) => a && String(a).trim());

  const rows = [];
  const line = (k, v) => { if (v !== undefined && v !== null && v !== '') rows.push(`| ${k} | ${v} |`); };
  const travelNote = travel.note ? `（${travel.note}）` : '';
  const travelState = travel.state || travel.state_after;

  const digestLines = [
    `## WorkBuddy 打卡日报 · ${day}`,
    '',
    `- **打卡**：${checkinLabel}${typeof checkin.streak_days === 'number' ? `，连续 ${checkin.streak_days} 天` : ''}`,
    `- **今日积分**：${checkin.today_credit !== undefined ? `+${creditText(checkin.today_credit)}` : '—'}`,
    `- **活动累计积分**：${creditText(checkin.total_credits)}（签到累计发放，非账户余额）`,
    `- **猫猫旅行**：${travelLabel}${travelNote}${travelState ? `（state=${travelState}）` : ''}`,
    `- **运行模式**：${data.mode === 'cloud' ? 'GitHub Actions（云端 token）' : data.mode === 'local' ? '本机（Electron 解密登录态）' : '未知'}`,
    `- **脚本版本**：${data.script_version || 'unknown'}（schema ${data.schema || '—'}）`,
    `- **登录态**：${token.exp ? `${token.expires_in_days} 天后再到期（${token.exp}）` : '未提供 token 过期信息'}`,
    '',
    `### 告警${finalAlerts.length ? `（${finalAlerts.length}）` : ''}`,
    finalAlerts.length ? finalAlerts.map((a) => `- ${a}`).join('\n') : '无',
    '',
    data.report ? `> ${String(data.report).replace(/\n/g, '\n> ')}` : '',
  ].filter((l) => l !== undefined);

  line('打卡', checkinLabel);
  line('今日积分', checkin.today_credit !== undefined ? `+${creditText(checkin.today_credit)}` : undefined);
  line('连续天数', checkin.streak_days !== undefined ? `${checkin.streak_days} 天` : undefined);
  line('活动累计积分', creditText(checkin.total_credits));
  line('猫猫旅行', travelLabel);
  line('登录态', token.exp ? `${token.expires_in_days} 天后到期（${token.exp}）` : undefined);
  line('模式', data.mode);
  line('脚本版本', data.script_version);

  const mailMarkdown = [
    `**WorkBuddy 打卡日报 · ${day}**`,
    '',
    '| 项目 | 状态 |',
    '| --- | --- |',
    rows.join('\n') || '| 状态 | 无数据 |',
    '',
    finalAlerts.length ? `**告警**\n\n${finalAlerts.map((a) => `- ${a}`).join('\n')}` : '',
    data.report ? `> ${String(data.report)}` : '',
  ].filter((l) => l !== '').join('\n');

  const subjectIcon = !success || !daySignedIn ? '⚠️' : claimedByJob ? '✅' : '☑️';
  const streakPart = typeof checkin.streak_days === 'number' ? `连续${checkin.streak_days}天` : '';
  const mailSubject = `[WorkBuddy] ${day} ${subjectIcon}${streakPart ? ` ${streakPart}` : ''}${finalAlerts.length ? '（有待处理告警）' : ''}`.replace(/\s+/g, ' ').trim();

  const fields = {
    success: success ? 'true' : 'false',
    day_signed_in: daySignedIn ? 'true' : 'false',
    claimed_by_job: claimedByJob ? 'true' : 'false',
    checkin_result: (checkinResult || 'NONE').slice(0, 64),
    today_credit: checkin.today_credit === undefined ? '' : creditText(checkin.today_credit),
    streak_days: checkin.streak_days === undefined ? '' : String(checkin.streak_days),
    total_credits: creditText(checkin.total_credits),
    travel_result: String(travel.result || '').slice(0, 32),
    travel_state: String(travel.state || travel.state_after || '').slice(0, 64),
    needs_attention: needsAttention ? 'true' : 'false',
    alert_count: String(finalAlerts.length),
    token_exp: token.exp || '',
    token_days_left: token.expires_in_days === undefined ? '' : String(token.expires_in_days),
    report: String(data.report || '').replace(/[\r\n]+/g, ' ').slice(0, 600),
    mail_subject: mailSubject,
    mail_markdown: mailMarkdown,
    digest: digestLines.join('\n'),
  };

  const notifyPayload = JSON.stringify({
    event: 'workbuddy-checkin',
    date: day,
    success,
    day_signed_in: daySignedIn,
    checkin_result: checkinResult,
    streak_days: checkin.streak_days,
    total_credits: checkin.total_credits,
    travel_result: travel.result,
    needs_attention: needsAttention,
    alerts: finalAlerts,
    title: mailSubject,
    text: mailMarkdown,
  });

  return {
    digest: digestLines.join('\n'),
    mailMarkdown,
    mailSubject,
    fields,
    notifyPayload,
    alerts: finalAlerts,
    needsAttention,
    success,
    daySignedIn,
    checkinLabel,
    travelLabel,
  };
}

/** 写 GitHub Actions 输出文件（支持多行值） */
function writeOutputFile(file, values) {
  if (!file) return;
  let buf = '';
  const delimiter = 'WB_CHECKIN_EOF';
  for (const [key, value] of Object.entries(values)) {
    const str = value === undefined || value === null ? '' : String(value);
    if (str.includes('\n')) {
      buf += `${key}<<${delimiter}\n${str}\n${delimiter}\n`;
    } else {
      buf += `${key}=${str.replace(/[\r\n]+/g, ' ')}\n`;
    }
  }
  fs.appendFileSync(file, buf, 'utf8');
}

function main() {
  const { data, error } = loadResult(RESULT_FILE);
  const built = buildReport(data, error);
  const values = Object.assign({}, built.fields, {
    digest: built.digest,
    mail_subject: built.mailSubject,
    mail_markdown: built.mailMarkdown,
    notify_payload: built.notifyPayload || '{}',
  });

  try {
    writeOutputFile(process.env.GITHUB_OUTPUT, values);
  } catch (e) {
    console.error(`[report] 写 GITHUB_OUTPUT 失败：${e.message}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      const base = 'https://github.com/' + (process.env.GITHUB_REPOSITORY || '') + '/actions/runs/' + (process.env.GITHUB_RUN_ID || '');
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `${built.digest}\n\n<sub>${data ? `run：${base}` : ''} · 生成于 ${new Date().toISOString()}</sub>\n`,
        'utf8',
      );
    } catch (e) {
      console.error(`[report] 写 GITHUB_STEP_SUMMARY 失败：${e.message}`);
    }
  }

  console.log(built.digest);
  // 解析步骤本身始终成功：是否告警交给 needs_attention / 后续步骤判断
  process.exitCode = 0;
}

main();

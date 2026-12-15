#!/usr/bin/env node
/**
 * 解析层测试：对 scripts/report.mjs 跑若干 fixture，断言 GITHUB_OUTPUT 里的关键字段与 stdout 文案。
 * 不依赖任何测试框架（保持零依赖），失败时以非零码退出。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const reportScript = path.join(repoRoot, 'scripts', 'report.mjs');

const cases = [
  {
    fixture: 'result-already.json',
    expect: {
      success: 'true',
      day_signed_in: 'true',
      claimed_by_job: 'false',
      checkin_result: 'ALREADY',
      streak_days: '54',
      total_credits: '5400',
      needs_attention: 'false',
      alert_count: '0',
      token_days_left: '27.1',
    },
    stdout: /连续 54 天/,
  },
  {
    fixture: 'result-claimed.json',
    expect: {
      success: 'true',
      day_signed_in: 'true',
      claimed_by_job: 'true',
      checkin_result: 'CLAIMED',
      today_credit: '100',
      alert_count: '0',
    },
    stdout: /本次打卡成功/,
  },
  {
    fixture: 'result-failed.json',
    expect: {
      success: 'false',
      day_signed_in: 'false',
      checkin_result: 'AUTH_REJECTED',
      needs_attention: 'true',
      travel_result: 'SKIPPED',
    },
    stdout: /登录态被服务端拒绝/,
  },
  {
    fixture: 'result-legacy.json',
    expect: { day_signed_in: 'true', checkin_result: 'ALREADY', streak_days: '44' },
    stdout: /连续 44 天/,
  },
  {
    fixture: 'result-empty.json',
    expect: {
      success: 'false',
      day_signed_in: 'false',
      checkin_result: 'NONE',
      needs_attention: 'true',
      alert_count: '1',
    },
    stdout: /没有拿到脚本结果/,
  },
];

function readOutputs(file) {
  const map = {};
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const single = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (single) {
      map[single[1]] = single[2];
      continue;
    }
    const multi = /^([A-Za-z0-9_]+)<<(.+)$/.exec(line);
    if (multi) {
      const [, key, delimiter] = multi;
      const collected = [];
      i += 1;
      while (i < lines.length && lines[i] !== delimiter) {
        collected.push(lines[i]);
        i += 1;
      }
      map[key] = collected.join('\n');
    }
  }
  return map;
}

let failures = 0;
for (const testCase of cases) {
  const fixturePath = path.join(here, 'fixtures', testCase.fixture);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-report-'));
  const outputFile = path.join(tmpDir, 'output.txt');
  fs.writeFileSync(outputFile, '');

  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [reportScript, fixturePath], {
      env: { ...process.env, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: 'test/test', GITHUB_RUN_ID: '1' },
      encoding: 'utf8',
    });
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${testCase.fixture}: 解析脚本执行失败`);
    console.error(error.stderr || error.message);
    continue;
  }

  const outputs = readOutputs(outputFile);
  const problems = [];
  for (const [key, expected] of Object.entries(testCase.expect)) {
    if (outputs[key] !== expected) problems.push(`  ${key}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(outputs[key])}`);
  }
  if (testCase.stdout && !testCase.stdout.test(stdout)) {
    problems.push(`  stdout 未匹配 ${testCase.stdout}`);
  }
  for (const required of ['digest', 'mail_subject', 'mail_markdown', 'notify_payload']) {
    if (!outputs[required]) problems.push(`  缺少输出 ${required}`);
  }

  if (problems.length) {
    failures += 1;
    console.error(`FAIL ${testCase.fixture}`);
    for (const problem of problems) console.error(problem);
  } else {
    console.log(`ok   ${testCase.fixture}`);
  }
}

if (failures) {
  console.error(`\n${failures} 个用例失败`);
  process.exit(1);
}
console.log('\n全部通过');

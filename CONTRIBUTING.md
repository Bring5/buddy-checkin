# 贡献指南

欢迎 Issue / PR。这个项目刻意保持**零第三方运行时依赖**（只用 Node.js 标准库），请优先在这个前提下实现需求。

## 本地开发

```bash
node --version                 # 需要 18+
npm test                       # = node --check + 解析层 fixture 测试
node buddy_checkin.js --version
node buddy_checkin.js --status # 需要本机已登录 WorkBuddy（只读，不领取）
```

## 改动约束

1. `buddy_checkin.js` 保持单文件、无外部依赖；新增逻辑优先放进已有函数，避免引入框架/构建步骤。
2. 任何新增的**输出字段**都视为对下游（GitHub Actions、`scripts/report.mjs`、邮件、webhook）的契约：
   - 只做新增、不做破坏性改名；破坏性变更提升 `VERSION` 主版本并同步更新 `README` 的输出契约表；
   - 新字段加入 `scripts/report.mjs` 的解析与 fixture。
3. 输出/日志里**绝不允许出现 token 或请求头**；测试用假 token，不要用真实登录态跑 PR 的 CI。
4. 工作流里新增步骤时，默认给 `if: always()`（通知类步骤）并考虑 job 的最终判定，避免再次出现
   「失败却全绿、静默丢通知」的问题。
5. 提交信息用中文或英文皆可，建议带前缀：`feat:` / `fix:` / `docs:` / `chore:`。

## 提 PR 前

- `npm test` 通过；
- 涉及工作流改动时，用 `workflow_dispatch` + `dry_run=true` 在 fork 仓库跑一次；
- 更新 `README`（行为、配置、排障）与 `CHANGELOG` 式段落（README 的「版本历史」）。

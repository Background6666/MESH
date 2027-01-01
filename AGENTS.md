# MESH 开发和交付

- 仅在开发仓库或独立 Git 工作副本内改动。正式 releases、release.json、41842 服务以及正式 SQLite 数据库属于发布环境。默认使用 D:/AI Studio/runtime/node.exe 和 D:/AI Studio/runtime/git/cmd/git.exe。
- Node 24 直接运行 TypeScript。不得使用 enum 或构造函数参数属性，纯类型使用 import type。SQLite 升级只允许新增表或新增可空、带默认值的列。
- 验证正常入口。绑定 Git 工作目录的工作项目，从界面点发送或通过 API 传入任务即可生成隔离副本，安全写入并运行测试。显式只读和按量付费限制始终生效。
- 每批提交前运行 Node 24 的 `--test test/studio.test.ts`。所有用例必须通过，零失败、零跳过，本批变更必须有测试覆盖。逐个运行 `node --check` 检查本批修改的 web/*.js。
- 每批还需执行 `node test/smoke-real.mjs`。检查桌面与手机界面、真实点击、控制台和 HTTP 错误，并使用真实订阅 CLI 在临时 Git 仓库验收落盘、测试、独立审查和合并。新界面入口应扩充脚本覆盖。mock 测试用于回归与故障注入，不能代替实测。临时服务、浏览器和数据库由脚本清理。不得调用按量付费 API 或发送真实通知。
- 记录独立测试、浏览器、CLI 冒烟和实测耗时。门禁通过后才提交或推进下一批。真实账号不可用、测试失败或验收证据缺失须如实记录。
- 手机端、iPhone 打包或远程中继有变化时，先运行 `node test/verify-mobile.mjs`。它检查 iPhone 资源包、隔离中继、模拟苹果推送和真实浏览器配对，零云模型调用。运行前在 `mobile-ios/` 和 `remote-relay/` 安装锁定的测试依赖。全量门禁会先执行这一步，通过后才启动真实订阅模型。真实冒烟设定截止时间、Token 和调用次数上限，异常就停并保留原因。

## 一键门禁（0-Token）

- `node test/static-audit.mjs`（`npm run verify:static`）：纯 Node 静态审计，不调用模型或网络。检查项依次为 `ts-node24`（enum、构造函数参数属性、非 declare 的 namespace、`import =`/`export =`、相对导入纯类型却未用 `import type`；src/test 源文件无 UTF-8 BOM）、`js-syntax`（`web/**/*.js` 与 `test/**/*.mjs` 以模块语法经 `process.execPath --check` 检查，web 经典脚本自动回退；web 文件无 BOM）、`asset-registry`（HTML src/href 与 JS import 引用的资源必须在 `src/desktop.ts` 注册，注册文件必须存在、MIME 与扩展名相符、路由不重复；`<button>` 与 `role="button"` 元素上的 `data-*` 属性必须在白名单内，即被 JS/CSS 通过 dataset、`[data-x]` 或 getAttribute 读取，`data-action/act/cmd/command` 的静态值必须有 case/比较字面量、映射键或选择器处理；release.json 无 BOM、为合法 UTF-8 JSON 且非空）、`api-routes`（web 中的 `/api/...` 字面量与模板串必须命中 src 中的精确路由、`startsWith` 前缀或 `/^\/api\//` 正则）、`i18n-keys`（`web/i18n.js` 的 zh/en 键一一对应、无重复键；`data-i18n*` 引用的静态键必须存在）、`db-append-only`（禁止 DROP/RENAME/ALTER COLUMN、TRUNCATE、非“建新表-拷贝-改名”的 DROP TABLE、NOT NULL 无 DEFAULT 的新增列，支持跨行写法，注释内不误报）。通过行格式为 `[PASS] <id> (<毫秒>ms)`。
- 参数：`--root <dir>` 审计任意目录（缺少 src/ 或 web/ 时相关检查报 FAIL），`--only id1,id2` 只跑指定检查。违规输出格式为 ` - <id> <相对路径>:<行号> <说明>`，任一失败退出码为 1，最后一行为总耗时。
- 确属“建新表-拷贝-改名”以外的合规迁移，须在该行或上一行注释写 `audit-allow: db-append-only` 并在评审中说明理由。
- `node test/verify-all.mjs --fast`（`npm run verify`）：执行 static-audit、逐个 `--check` 检查 web/*.js、team-web/*.js 与 test/*.mjs，并行运行 invariants、agent-harness、planned-capabilities 和 studio 测试。studio 默认按确定性分片并行，汇总器核对每个顶层用例恰好运行一次；`--studio-shards N` 可指定 1–32 个分片，`--serial` 或 1 个分片走原单进程路径。studio 要求零失败、零跳过、零 todo，通过数不少于 105，可用 `--min-studio-pass N` 调整。最后一行打印退出码与总耗时；`--report <json>` 把退出码和各步耗时写入报告文件，外层工具因超时拿不到退出码时以报告为准（报告放在仓库外）。外层命令有时长上限时，门禁也会把退出码和快照指纹写进默认报告（系统临时目录 `mesh-verify-all/`），或先运行 `node test/verify-all.mjs --fast --detach`，再反复运行 `node test/verify-all.mjs --status --wait 25` 直到结束：status 会校验报告中的快照指纹（src、web、test、mobile-ios、remote-relay、team-web、package.json、AGENTS.md）与当前工作副本一致，然后以报告里的退出码退出；仍在运行时返回 3，指纹不一致时返回 1。`--full`（`npm run verify:full`）在快速门禁全部通过后先运行 `node test/verify-mobile.mjs`，再运行 `node test/smoke-real.mjs`。`--bail` 遇到首个失败即停止。所有子进程均用 `process.execPath` 启动。
- 每批提交前至少运行 `--fast` 并记录各步耗时；发版前运行 `--full`。门禁报告包含 `mobile-ios/` 和 `remote-relay/` 源码指纹。期间源码发生变化时，本次结果不能用于交付。门禁失败不得提交。

# DeployDock 工程研发规范

版本 0.1 · 2026-12-20 · M0 工程基线（待仓库负责人合并）
依据 [架构总纲 v0.3](../architecture/architecture-proposal.md)、[ADR](../architecture/adr-validation.md)、[API 契约](../architecture/api-contract.md)。本规范不是运行结果或已选定精确依赖清单。

## 1. 协作与事实来源

| 角色 | 责任 |
| --- | --- |
| 项目负责人 | 决定产品边界和技术取舍，运行/体验验收，确认安全影响，批准 PR 与发布 |
| ChatGPT | 维护产品/UX/架构/研发计划、Issue、验收、评审 PR 及测试证据；重大变化先讨论后记录 |
| Codex | 阅读仓库规则和任务，给出简短计划，按范围实现、测试、提供证据与 PR，不自行合并或生产发布 |

Git 仓库是跨对话、跨工具的事实源。已合并的设计与明确 Issue 优先于聊天中未记录的建议；冲突停下来评审。AGENTS.md 是仓库行为约束，详细规则在本规范与各设计文件中，避免反复贴整个 PRD。参考 [OpenAI Codex workflow guide](https://developers.openai.com/cookbook/examples/codex/iterating-development-workflows-with-codex)。

## 2. 目录和技术边界

- apps/web（React、TS、Vite、Ant Design）、apps/api（NestJS 控制面）、apps/worker（NestJS standalone worker）。按 feature / module 划分，保持独立入口、运行配置与 build。
- packages/contracts 共享纯 DTO/状态/类型，packages/domain 仅必要纯领域规则，packages/persistence 和 packages/adapters 服务端专用；按需要逐步创建，不为目录完整建空抽象。web 禁止导入 server-only 包；API 不依赖高权限 Docker 执行实现。
- infra/compose、infra/scripts 为平台自身部署与运维，tests/fixtures 只含虚构的可信测试应用，docs/engineering 记录任务/PoC，docs/operations 随运维阶段逐步建设。
- M0 推荐 pnpm workspace（不预引入 Nx/Turborepo）；选择前核对 Node LTS、pnpm、React、Vite、Ant Design、NestJS、PG、容器基础镜像的官方兼容性、维护和许可证；记录精确版本及理由。不得使用浮动 latest 作为生产版本；锁定 lockfile 与包管理器/Node 版本，真实云目标 CPU 架构待确定。不要因为 Mac 可运行就声称 Linux 已验收。Prisma、pg-boss、Caddy、GitHub App 在对应 PoC 确认后才加入正式实现。
- 初期先最小 Web/API/独立 Worker/开发 PG；不提前实现或建空业务模块、所有实体表、通用组件平台、通用工作流 DSL。

## 3. 编码规范

- TypeScript strict 与类型边界；禁止无理由 any、非空断言、@ts-ignore 或 suppress，禁止扩大 lint 例外掩盖问题。跨层 DTO/领域模型/ORM 实体分开，外部输入必须运行时验证。命名按领域语义；文件命名统一和公开导出；复杂流程优先小函数、清楚分层而非注释复述。
- 前端 feature 内保留页面/组件/API/hooks；TanStack Query 在真实 API 接入时负责服务器状态，避免重复缓存和过早全局状态管理。Ant Design theme token 统一语义，主题、焦点、键盘交互、控件可操作反馈及 loading/empty/error/unknown；UI 必须按 [UX](../ux/ux-design.md) 和业务真实状态实现。日志列表有界/增量，禁止渲染未经处理的 HTML。工程初始化仅有可访问骨架和两个主题验证，不伪造复杂页面。
- 后端 controller 做传输/校验，application service 负责事务/授权和协调，domain 处理状态机与不变式，adapter 对接数据库或 Docker 等。模块间公开 service/API，不横跨模块任意改写。数据库迁移可审查、可重复测试，避免在代码启动时自动 destructive reset 或以 SQLite 替代 PG 并发约束。
- API 保持已确认 RESTful 为主、业务操作/必要复杂查询 POST；资源 Path、筛选 Query、业务 Body。写操作资源级授权（当前及关联对象）、CSRF/请求校验，防重复请求、跨项目越界；配置变更 CAS。日志和错误采用 request ID / job ID、稳定 code 与脱敏输出。
- Worker 只能消费可信结构化任务与严格声明的 Compose 子集；不拼接 shell、不提供任意命令或主机文件读取入口。不得盲目重试 uncertain 状态，不自动清理持久数据与全局资源；所有主机副作用先有持久化 intent，并能查证。涉及 Docker socket 的测试专用隔离 VM。

## 4. 配置、安全与交付

环境文件一律 schema 校验；.env.example 只提供明确占位，并记录必须/可选。开发资源使用独立 Compose project name、localhost 绑定、随机/可控开发端口，PG、worker、proxy admin 不对外。开发数据库与生产隔离；镜像或 CI 无真实秘密，API 与受管容器不可获取 Docker 管理权限或平台密钥。公共仓库不存候选私有项目标识/配置，更不存真实数据。用 .gitignore 排除真实 env、node_modules、编译物、覆盖率、IDE/临时日志。对日志与截图执行脱敏。

重大 ADR 变更：记录动机、替代、约束/代价、测试证据及迁移影响；同一个 PR 不跨无关功能。不得自动 push main、自动合并、自动生产部署或引入收费资源。测试环境不包含既有用户应用；禁止全局 Docker prune、未经许可的数据删除及危险挂载。

## 5. Git 与任务流程

1. GitHub Issue 包含 ID/目标、F/T/V/ADR、范围/非目标、验收标准、测试与前置条件；只实施当前 Issue。
2. 从最新 main 新建分支（建议 feat/m0-01-bootstrap、test/m0-02-docker-poc、fix/xxx、docs/xxx）。保留用户现有改动，不在 main 开发或 force push。
3. 小批变更；提交建议 Conventional Commits（feat/fix/docs/test/chore/refactor）；描述原因、相关任务。不得提交未经审查的秘密、未经批准的生成大文件或者依赖。
4. PR 链接 Issue，包含变更摘要、范围外、实际运行命令及结果、涉及安全/数据影响、截图（UI）、待验证项及风险。可先 Draft，验证完成后 Ready；负责人检查通过后合并。Issue 以合并及验收证据为准，不只看代码。
5. 若测试失败、环境缺 Docker、私库授权或版本兼容，记录 BLOCKED/FAIL，不降级质量门槛；执行替代方案须记录原因，重要变化提交 ADR。代码 review 顺序：权限/数据错误 → 行为与恢复 → 测试 → 可维护性 → UI。

## 6. 统一工程命令及 CI（待 M0-01 实现）

| 命令 | 目的 |
| --- | --- |
| pnpm install --frozen-lockfile | 按锁文件可重复安装（首次生成 lockfile 用 pnpm install） |
| pnpm dev | 根入口启动本地 Web/API/Worker 所需进程；PG 等前置服务有清晰说明 |
| pnpm lint | ESLint 检查全部相关包 |
| pnpm format:check | 格式化检查，不隐式修复 CI |
| pnpm typecheck | 完整 TS 类型检查 |
| pnpm test | 真实单元测试（各 app 最小 smoke/关键逻辑） |
| pnpm build | 每个 app 可独立生产构建 |
| pnpm test:integration / pnpm test:e2e | 逐步在对应 Issue 引入真实 PG/隔离 Docker/Playwright；未落地不可伪造脚本 |

CI 在 pull_request / main push 上按锁文件安装 → lint/format:check/typecheck → unit → build；设最小权限（如 contents read），依赖固定可审查引用；PR 不获取生产 secrets、不运行部署、不把不可信 PR 带进带主机权限 runner。后续集成、镜像构建、E2E 逐步增加，不用空命令/始终通过的测试。真实 Docker 权限/故障注入仅专用隔离环境。验证报告必须是实际运行；CI 绿色不等于生产级通过。

## 7. Definition of Done

- 行为符合 Issue 当前目标和对应 F/T/V；未实现的非目标清晰。
- 合适的单元/集成/端到端证据；通过命令、可复现前置条件及真实结果；注明未跑、失败、架构差异。
- 正常、异常、重复调用/网络/重启等风险按任务需要覆盖；错误状态不伪造。
- 静态检查、类型、测试、构建通过；源码、锁文件、示例配置、README/相关文档一致；权限与秘密检查完成。
- PR 可审查并由用户合并。设计 PoC 通过不等于业务功能完成，M3 生产门槛与 PRD 验收独立。

## 8. PoC 报告模板

每项归档 docs/engineering/poc/，形成版本化证据。只记录脱敏信息，禁止原始秘密。
- V 编号 / Issue / ADR / commit；日期、主机 OS、CPU 架构、Docker/Compose/Node/PG/工具版本。
- 前置条件、预期行为、实际运行命令及退出码、结果摘要/证据路径。
- PASS / FAIL / BLOCKED / NOT RUN；失败根因、不可保证之处、下一步/备选及 ADR 推荐。
- 测试资源归属及清理结果；不得清理非测试对象，不关闭未知状态事故。未实际运行不标 PASS。

以上约束适用于实际开发与 AI 代码生成；以最小、可复验的工作增量确保完成。

# DeployDock M0 研发计划（架构验证与工程初始化）

版本 0.1 · 2026-12-20
前置：产品、UX、详细架构设计 PR #2/#3/#4 已合并（main 中架构总纲 0.3）；[工程规范](./engineering-standards.md)、[AGENTS.md](../../AGENTS.md)。M0 以架构验证 V-01～09 为明确门槛，不实现完整 M1 页面/API。候选工具只有验证通过才能作为标准依赖或记录经评审的替代方案。

## 1. 交付与实施顺序

| 工作项 | 交付 | 前置与验收依据 |
| --- | --- | --- |
| M0-01 最小工程初始化 | pnpm workspace、最小 Web/API/Worker、开发 PG、本地运行说明、CI 命令及测试、版本记录；不绑定未验证 ORM/队列/代理 | 工程规范、ADR-001/002/003/008/010；V-01 环境/基础验证部分 |
| M0-02 Docker 与资源隔离 PoC | 最小 app+PG fixture 两套实例、路径/命名/网络/卷核对、允许/拒绝安全子集及 Docker CLI 适配验证 | M0-01；V-01/02；Compose 危险声明拒绝在主机副作用前，测试 Linux VM |
| M0-03 PG 任务队列与事务 PoC | ORM 候选与 pg-boss，outbox、唯一约束/CAS、epoch、重复消息，真实 PG 并发试验 | M0-01；V-03；不做业务 Deploy API |
| M0-04 中断恢复与制品 PoC | 构建/执行断点、外部副作用 intent、真实状态核对、旧制品与卷保护 | M0-02/03；V-04/05；可确认/未知严格区分 |
| M0-05 GitHub 与身份安全 PoC | 公有及单一授权测试仓库、最小权限/撤销、短期 token、会话/CSRF、秘密与日志检查 | M0-01/02；V-06；涉及用户私有 repo 须单独授权 |
| M0-06 访问入口及 SSE PoC | 两个测试域名、代理 revision/隔离/失败、HTTP SSE+游标、慢客户端与权限过期 | M0-02/03；V-07/08；仅本地测试入口，真实证书 M3 |
| M0-07 PG 数据保护 PoC | 备份最小 PG、隔离恢复、平台元数据与密钥恢复演练（测试数据） | M0-02/03；V-09；异机 RPO/RTO M3 |
| M0-08 评审退出 | 汇总 V-01～09 证据、候选 ADR 实证更新、兼容矩阵、后续 M1 Issue | M0-01～07；已通过或按表明确阻断，未经必要验证不得宣称 M0 全完成 |

M0-01 是唯一立即启动的实现任务；后续按依赖创建/细化 Issue。允许不互相依赖的实验在经负责人同意后并行，但默认逐项，避免过宽任务。若 Mac/当前机器无法满足隔离 Linux/Docker 安全验证，将相应 V 标 BLOCKED；不降级安全方案，先使用单独 Linux VM/明确授权测试主机。不得在公司内网或用户既有生产实例测试。没有真实 GitHub App/域名/生产凭证时记录阻塞，真实 HTTPS、真实异机恢复和生产性能留至 M3。

## 2. M0-01 工程任务详述

目的：让本地可独立启动和构建三个应用，建立可重复交付的最小骨架，后续 PoC 可在统一环境运行。不是完整应用，不需要任何真实外部账号、云服务器或平台私有仓库连接。

### 范围

- 先检查 Mac 的实际系统、CPU 架构、Node/pnpm、Docker/Compose 版本，选择维护中的兼容版本（官方依据、精确版本、lockfile、版本管理文件、版本记录）。仅在已有工具/用户许可内执行；缺工具报告安装说明，不擅自全局安装或改主机设置。
- 建立 workspace 根文件、apps/web、apps/api、apps/worker、必要的轻量共享 contracts（如最小健康响应类型，仅需要时）；ESLint/Prettier、TS 配置、gitignore、锁文件、无真实值 .env.example。不要提前创建实际业务 schema 或空泛架构包。
- Web React + TypeScript + Vite + Ant Design；展示 DeployDock 初始工程状态、浅色/深色/跟随系统主题切换，实际调用 API 的健康端点、loading/成功/失败/未知；无假项目/曲线/部署 UI。只开发骨架，完整原型页面 M1 实现。
- API NestJS + TypeScript，GET /health/live（存活）、GET /health/ready（必要依赖健康，PG 不通返回 503）、统一基础错误/配置校验；健康不返回秘密、版本详情或主机信息。开发服务绑定 localhost，健康端点不扩张为业务接口。
- Worker 为独立 NestJS 进程，使用独立配置、结构化启动/停止日志与优雅关闭，验证可以独立运行并可检查 PG 连接；暂无业务队列消费，无 Docker socket、无模拟部署成功。Web/API 不持有 Docker 控制能力。
- 开发 PG 使用单一专用 compose project / volume，明确可用性检查，固定受支持版本，绑定 localhost 开发端口或专用内部网络；示例配置仅开发占位，真实配置不给仓库。pg 驱动可临时用于健康检查，明确非最终 ORM 决策。Docker 可用时真实启动、断开、恢复验证 readiness；无 Docker/独立 PG 则报告 BLOCKED。
- CI 最小 GitHub Actions（pull_request/main push，锁文件安装、lint/format/typecheck/test/build，最小权限，无真实 secrets/部署），附根脚本和 README 安装、启动、检查、环境变量、故障排查。使用真实最小 unit/smoke tests，覆盖 API liveness/readiness 的依赖可用/不可用逻辑、Web 主题/健康呈现状态和 Worker 生命周期可测逻辑，不伪造通过。

### 非目标

不实现登录、用户管理、项目创建、GitHub OAuth/App、业务 CRUD、部署任务或状态机、Docker 构建控制、SSE 日志、Prisma/pg-boss/Caddy 正式集成、完整前端原型、生产镜像发布。不得在现有应用或真实生产环境测试、暴露 Docker socket、购买资源或创建真实凭证。

### 可执行验收

1. 全新 clone 后按 README 在测试环境安装：首次生成 lockfile 后用 pnpm install --frozen-lockfile 可复现；记录 Node/pnpm/React/Nest/PG/Docker/Compose 版本及实际 CPU/OS。
2. pnpm lint、pnpm format:check、pnpm typecheck、pnpm test、pnpm build 均真实运行且成功，报告实际测试数量及任何未执行测试；不能使用占位脚本。
3. 按 README 启动开发 PG、API、Worker、Web；浏览器 UI 可访问，三个进程可独立运行/停止；切换浅/深/系统主题；API 健康状态真实。
4. 仅关闭本任务 PG（不得停止其它实例、不得删 volume），验证 liveness 与 readiness 区别、503 与 Web 非健康反馈；恢复同一 PG 后再次通过；停止 Worker 不导致 API 不可用；无业务副作用。若测试环境不具备条件，写阻塞原因并留待用户实际验证，不标成功。
5. CI 文件、依赖、README、环境示例与 AGENTS 规范一致，无真实秘密、生成物、Docker 权限或隐藏生产操作。PR 附改动路径、测试命令、执行结果、UI 截图及剩余 V-01 事项。
6. 审核并合并 M0-01；M0-02 优先完成真实 Linux Compose 权限和完整 V-01/02，而非声明 M0-01 已完成整个 V-01。真实 Postgres 事务、ORM 和队列在 M0-03。

### 推荐交接

用户在本机 Codex 打开仓库根目录，拉取最新版 main（先确保无未保存改动），按 GitHub Issue 执行。Codex 开独立分支、提交 PR，负责人在本机验证、ChatGPT 审查测试证据，用户合并。不需要手动拷贝设计文档。

## 3. 质量与 M0 退出

每个 PoC 的证据按 [工程规范 §8](./engineering-standards.md) 提交至 docs/engineering/poc/，实际失败或条件未满足必须记录。未经实测不锁定候选库或标 PASS；候选替代需记录 ADR。M0-08 评审兼容矩阵、各项 V、权限与副作用、任务一致性和恢复限制；必要安全 P0 未通过不进入对应生产功能。通过 M0 不替代 M1～M3 的功能/真实上线验收。

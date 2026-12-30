# DeployDock ADR 与架构验证计划

版本 0.3 · 2026-12-20 · [产品基线](../product/prd.md) · [架构总纲](./architecture-proposal.md)

## 1. 决策记录

状态说明：已确认 = 用户明确批准的方向；候选 = 本详细设计建议，需评审并完成适用验证；保留 = 目前不决定。每项验证完成记录日期、运行环境、版本、证据、结论、影响及复议条件；变更已确认架构需独立 ADR/PR，日常实现细节不逐项发起评审。

| ADR | 状态 | 决策/理由与主要代价 | 替代/验证 |
| --- | --- | --- | --- |
| 001 前端 | 已确认 | React + TS + Vite + Ant Design；适合 B 端 SPA，熟悉生态、双主题 | 不采用 Vue3 或 Next.js SSR；UI 细节按原型迭代 |
| 002 后端与形态 | 已确认 | NestJS + TS，模块化单体 API 与独立 Worker；职责/运行隔离，仍共用主库 | 不为单主机引入微服务；Worker Docker 权限需验证 |
| 003 持久化 | 基线已确认、ORM 候选 | PostgreSQL 主存储；Prisma 候选，关系/事务与迁移方便，复杂约束用 SQL | Drizzle/Kysely/pg 备选；验证 partial unique、CAS、事务、迁移和连接池 |
| 004 队列 | 候选 | pg-boss + PG outbox，减少额外 Redis 进程；调度和业务副作用仍需独立一致性 | 验证库版本、事务集成、锁/重复消费、失败恢复；确有需要才评估 Redis + BullMQ |
| 005 Docker | 候选 | Compose CLI（argv）构建、部署，受限 Docker inspect/stats/日志；支持矩阵而非完整规范 | SDK/Engine API 仅在明确收益时采用，测试版本/资源归属、路径与运行隔离 |
| 006 代理 | 候选 | Caddy 统一路由、HTTPS 与 revision 控制，减少外部证书维护 | Nginx + ACME；验证局部失败、全局配置、admin 隔离、证书状态及恢复 |
| 007 API 与日志 | API 风格已确认、SSE 实现待验证 | RESTful 为主、复杂业务/必要复杂查询 POST；资源 ID Path、筛选 Query、业务参数 Body；SSE、数据库 seq/续读 | 轮询可降级；测试断线、顺序、权限、慢客户端；接口规范见 [API 契约](./api-contract.md) |
| 008 工程形态 | 候选 | TypeScript monorepo，pnpm workspace；API/Web/Worker 独立构建，OpenAPI 类型与有限共享 domain/contracts | npm workspace；不预引入 NX/Turborepo，等构建瓶颈 |
| 009 观测 | 候选 | Docker 主机/容器 API、应用健康、结构化日志、PG 有界采集 | Prometheus/Grafana 等待指标规模有需求，不做通用监控 SaaS |
| 010 交付 | 候选 | GitHub Actions CI，生产镜像版本化、Compose 安装/升级、实际云验收；平台 CI 和受管 Git 自动部署分离 | 兼容 CPU 架构和锁定制品，CI 密钥最小权限 |
| 011 认证/凭证 | 候选 | 单管理员持久会话与 CSRF，安装初始化；GitHub App 最小仓库权限、短期 token；密文/外部 master key | 若 App 接入阻塞，评审细粒度短期凭证作为本地 PoC，不能宽权限长期 token 上生产 |
| 012 数据保护 | 候选 | 应用发布制品与数据库恢复独立，PG 逻辑备份、隔离恢复、离机存储 | 备份版本/容量、RPO/RTO、保留期、指定通知和云资源在 M3 落实 |

2026-12-20 负责人完成详细架构评审并认可设计方向，明确确认 001/002、003 的 PostgreSQL 持久化优先、007 的 HTTP 方法与参数设计。本详细方案作为架构设计基线进入 M0；其余候选项并非已验证的精确依赖、资源规格或可用功能，须按 V-01～09 逐项实测。M0 可依据实测选择等价替代并记录原因，重大边界变动另评审。

官方参考：[Docker Engine security](https://docs.docker.com/engine/security/)、[Compose config](https://docs.docker.com/reference/cli/docker/compose/config/)、[PostgreSQL partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html)、[Prisma transactions](https://www.prisma.io/docs/orm/prisma-client/queries/transactions)、[pg-boss](https://github.com/timgit/pg-boss)、[Caddy API](https://caddyserver.com/docs/api)、[GitHub App installation auth](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)。选定精确版本时记录官方兼容性、许可证、维护、安全公告和 Node/PG/Docker 约束；不根据文档默认示例硬锁过时或预览版本。

## 2. 工程目录建议（不是已创建代码）

```text
deploydock/
  apps/
    web/          # React + Vite 管理 SPA
    api/          # NestJS 控制面模块
    worker/       # NestJS 独立作业执行器
  packages/
    contracts/    # 公共 DTO、状态、生成类型（不含秘密）
    domain/       # 核心状态/策略，仅必要纯逻辑
    persistence/  # 数据访问与迁移（服务端专用）
    adapters/     # Git/Docker/Proxy（服务端专用，API 无主机控制依赖）
  infra/
    compose/      # DeployDock 自身本地/生产 Compose
    scripts/      # 受控安装、迁移检查、备份/恢复及诊断
  tests/
    integration/  # 真实 PostgreSQL
    e2e/          # Playwright / 测试 Docker 主机
    fixtures/     # 无秘密、可信、最小全栈测试对象
  docs/
    product/
    ux/
    architecture/
    operations/
  .github/workflows/
  AGENTS.md       # AI 实现约束、测试命令及禁止范围
```

monorepo 可采用 pnpm workspace；各 app 独立 Dockerfile 多阶段构建，用 lockfile 固定依赖，运行制品不含 dev 凭证。共享模块禁止浏览器引入服务端代码；业务模块的 application/domain/infra 分层按复杂度逐步形成，不建立重复抽象。API 的构建审计不能包含 Docker 执行器权限；只有 Worker 装必要 CLI/运行适配。M0 明确 Node LTS、包管理器、TypeScript、React/Nest、Ant Design、PG、Docker/Compose 版本和 CPU 架构矩阵；Mac ARM64 开发与 Linux AMD64/ARM64 目标不可假定镜像兼容。规范包含 lint/format/typecheck、测试、结构化错误、环境变量 schema、无真实秘密的 example 文件。避免可变 latest tag 用于正式发布。

## 3. M0 架构 PoC 阻断项（尚未执行）

| ID | 实验与环境 | 验收证据（通过才推进对应实现） |
| --- | --- | --- |
| V-01 | 隔离 Linux VM 安装 Docker/Compose，Mac 与 Linux 构建最小全栈 fixture | 可重复安装、版本/架构兼容清单，平台 volume 路径与工作目录映射无越界 |
| V-02 | 两套项目相同 service/volume 名，分别部署、启停、尝试访问邻居；提交危险 Compose/符号链接/环境变量测试 | 资源归属无冲突；危险项在副作用前拒绝；API/应用不能访问 Docker/平台 PG/admin；限制可信代码范围 |
| V-03 | PG + ORM + pg-boss 真实事务、十次并发 key 冲突、outbox 发送前后 kill、重复消息 | 任务不丢，最多一个活动 job；重复消息不启动第二次主机写；旧 epoch 不能覆盖 |
| V-04 | 构建期间 kill，Compose 操作前/后 intent 窗口、DB 暂停、Worker 重启 | 无盲目重跑；已发生副作用能核对，不明保持锁；真实状态与记录一致，旧应用或受影响范围明确 |
| V-05 | 构建/拉取固定镜像，分支推进后重试、历史版本丢失、数据写入后兼容回滚 | 固定 SHA/digest；旧制品可恢复，卷数据保留；缺制品/不兼容拒绝 |
| V-06 | 公有仓库及有权限最小测试私有仓库、撤销授权、秘密掩码/日志/镜像检查 | 授权失效禁止取码，既有容器不删，真实秘密不进入仓库/日志/制品；bootstrap 与 CSRF 验证 |
| V-07 | 本地两个域名/入口、代理配置并发/错误、重启、管理通道隔离 | 路由不串项目，失败不破坏有效配置，revision 可核查，应用不能访问 admin；真实 ACME 留 M3 |
| V-08 | SSE 高输出、断网、游标、过期会话；真实 PG 日志/容量与延迟测量 | 无保留范围内漏读、明确 gap，bounded buffer；目标 N-03/04 实测报告（非当前承诺） |
| V-09 | 测试 PG 写入再备份、另建隔离实例恢复、模拟平台密钥及元数据恢复 | 可读取验证数据、原卷不修改；记录备份恢复步骤、兼容版本、估计容量；M3 再实测异机与 RPO/RTO |

PoC 使用无业务/客户数据的本地 fixture、暂停/重启/破坏测试只在隔离 Linux 机器，不能误用用户现有线上应用。试点真实全栈项目仅在授权环境静态检查过，未实际构建部署；可在 M1 使用最小适配副本测试，不披露私有仓库配置。

## 4. 工程验证与阶段推进

| 阶段 | 可交付成果 | Gate |
| --- | --- | --- |
| 架构评审（已确认设计） | 架构总纲、系统/执行器/模型/API、候选 ADR | 负责人认可详细设计；不直接开业务实现，通过 M0 对应门槛后实施 |
| M0 | 版本/兼容矩阵、PoC 结果、最小工程与 CI、执行日志、ADR 实证更新 | V-01～09 按阶段阻断设计确认；任何危险权限/恢复问题优先解决，PoC 隔离，不宣称功能已上线 |
| M1 | 登录/初始化、公开私有仓库、项目配置、预检、固定 SHA 的 Compose 手工部署、日志和历史/基础运行状态 | T-01～09 + 相关 T-16/17/21；真实最小全栈项目可读写，测试结果可重现 |
| M2 | 服务运维、健康/资源、事件、保留制品、应用回滚 | T-10～14/19、T-16/17/21 相关；故障可诊断、历史及数据维持 |
| M3 | 域名 HTTPS、通知与备份/隔离恢复、平台安装升级与真实云上线 | T-15/18/20 及全部 P0 T-01～21；云配置与权限审查，恢复演练、监控和运维手册 |
| P1 | Git Push 自动部署 | 手动链路可靠、验签、去重、分支授权、并发；T-22/23；是否同 V1.0 后审 |

测试策略：纯领域逻辑 unit；真实 PG/queue 集成测试；小型 fixture 的 Linux Docker end-to-end（别在共享生产机跑）；Playwright 验证项目导入/部署/异常/续读/回滚关键 UX；CI 依赖锁、lint、typecheck、单元、集成、构建与镜像安全检查、变更契约；必要 Docker 权限类测试在专用 runner/隔离 VM。发布使用已通过测试的同一版本镜像（固定 digest 或受控不可变 tag），版本清单、迁移计划、回退/恢复策略、健康和人工批准；平台更新不得隐式删除受管应用。
 
每个 Codex 任务必须有 Issue（目标、涉及 F/T/V/ADR、范围、非目标、改动目录、验证步骤和 DoD），分支 + PR，先阅读仓库 docs/ 与 AGENTS.md，测试失败不得绕过；ChatGPT 维护设计/评审、Codex 实现与报告、负责人检查行为和决定合并。每次提交明确运行了哪些命令与缺失测试；需求或重大技术边界变化先改文档，不让实现默默扩张。 
   
## 5. 上线前保留决策

服务器架构与规格、实际云厂商、域名和管理面访问方法、通知渠道、备份存储目的地及费用、日志/镜像/备份保留量、RPO/RTO 与恢复演练结果、数据库迁移兼容性约束、外部应用接入权限、精确依赖版本；依据 M0/M1/M2 实测逐项收敛，不在本次未经授权购买资源、变更凭证或生产服务器。当前仅设计，无通过的 PoC 或生产验收证据。


## ADR-011 · M0-05 实证建议（2026-12-29，待评审）

Issue #14 / PR #15 的 [A 报告](../engineering/poc/m0-05.md) 和 [B 真实 App 报告](../engineering/poc/m0-05-b.md) 已提供真实 PostgreSQL/HTTP、受控 Git、单 Token 撤销及用户卸载安装的独立证据。建议采用单管理员持久会话/CSRF、GitHub App 仓库级只读短期 Token、固定 SHA 取码；授权失效阻止新取码，不删除或重启既有应用，不清理卷。App 定义存在与 installation 存在必须分开判断；认证/网络/服务端错误不得一律标记为已撤销。

候选状态保留，最终采纳由负责人评审。未证明自然一小时到期后的真实请求、卸载时仍有效 Token 的失效时刻或传播延迟；真实 HTTPS 浏览器行为、生产密钥加密/轮换和外部 master key 仍待后续门槛。限定 token 的唯一仓库列表不等同于 installation 全量授权审计，不能据此扩大权限或启用个人凭证回退。本段仅补充 ADR-011 的实证，未宣称其他 V 项或生产验收通过。

## ADR-006 / ADR-007 · M0-06 实证建议（2026-12-30，待评审）

Issue #16 的 [M0-06 报告](../engineering/poc/m0-06.md) 已用真实 Caddy 2.11.9、PostgreSQL 17.12、HTTP SSE 验证完整配置、全局锁/revision CAS、持久intent及实际配置核对、重启恢复和Unix socket权限；SSE保留范围内补读、内容摘要、慢客户端背压及会话失效有实测证据。建议继续采用上述方向，候选状态不自动变更。

ADR-006必须保留两项实证风险：错误加载若省略admin，可在失败前改变管理监听；固定完整admin配置后验证通过。A切换时B最终52次探测中发生1次传输失败并恢复，未错路由，不能宣称零停机。ADR-007建议任务级事务序号、持续PG补读、显式gap、有界缓冲及周期会话复核；正常代理日志p95 174ms、突发正常客户端p95 28ms只是指定VM短样本。N-03正式部署受理、真实HTTPS/浏览器显示及生产长期容量仍未验证，详见报告的指标口径与NOT RUN项。

### ADR-006 · PR #17 第一轮评审补充（2026-12-30，待评审）

[专项报告](../engineering/poc/m0-06.md#pr-17-第一轮评审v-07-reload-专项2026-12-30) 保留三轮独立实验及失败证据。最终修正探测器连接监听器累积后，80 次 A 切换、4,655 次 B 请求：基线 0/2,039 失败，切换组 54/2,616 次 ECONNRESET（新连接26、复用28），全部与 load 区间相交；无错路由、超时、5xx。8 条既有 SSE 在本样本未自然断开，1,656 条序号与内容摘要一致；未触发的 reload 断开恢复不算 PASS。

证据支持共享入口全量 reload 的连接生命周期竞争，尚无 TCP 抓包/服务端逐 socket 证明，不追补原始1/52的缺失诊断。客户端禁用复用已有负对照，不能作为修复；shutdown_delay 的固定版本实现不延迟共享 listener reload，stream_close_delay 针对 hijacked 连接，也不据此改普通 GET 的配置。未实测参数不宣称改善。建议保留 Caddy 候选及锁/CAS/intent/摘要恢复，接受短暂首次请求失败需负责人明确评审；可后续评估减少无效 reload，但本轮不引入生产架构或自动重试，不承诺零停机。测试工具缺陷已修正，代理中断仍为 FAIL 观察项；候选状态不自动变更。

# DeployDock 技术架构提案（架构总纲）

- 版本：0.3（详细设计评审完成，候选实现待验证）
- 日期：2026-12-20
- 依据：[项目立项书](../product/project-charter.md)、[PRD](../product/prd.md)、[UX 设计 PR #3](https://github.com/jly61/deploydock/pull/3)
- 状态：产品、UX 方向已确认。2026-12-20 项目负责人确认 React + TypeScript + Vite + Ant Design、NestJS + TypeScript、模块化单体控制面、独立执行器及 PostgreSQL 持久化优先；详细设计方向及 API 风格评审完成；具体实现待验证，M0 先行，不提前初始化业务功能。

## 1. 设计约束与原则

真实个人生产场景、单 Linux Docker 主机、可信 GitHub 项目、Compose 优先、完整前后端/数据库应用、持久化状态与数据、先手动再自动发布。平台自身与受管应用分别管理生命周期。技术复杂度要服务可靠交付，不为展示技术引入 Kubernetes、微服务集群、分布式消息系统或一堆基础设施。

采用模块化单体控制面 + 独立执行进程（已确认）；执行器需要与 Web 请求生命周期、Web API 权限和容器运行状态解耦，不等于微服务。所有状态、失败、恢复、权限、影响范围能追溯。先证明真实应用交付，再扩大支持范围。所有生产秘密与试点私有数据留在授权环境内。

## 2. 系统拓扑（逻辑提案）

```mermaid
flowchart TD
  U[管理员浏览器] --> W[管理 Web UI]
  W --> A[控制面 API / 模块化单体]
  A --> DB[(平台 PostgreSQL)]
  A --> Q[持久化任务记录及队列]
  Q --> E[隔离职责的部署执行器]
  E --> G[GitHub 源码与授权]
  E --> D[本机 Docker / Compose]
  E --> DB
  D --> P1[项目 A 服务与持久卷]
  D --> P2[项目 B 服务与持久卷]
  O[运行观测与事件收集] --> A
  O --> D
  E --> R[统一路由配置]
  V[应用访客] --> X[反向代理 / TLS]
  R --> X
  X --> P1
  X --> P2
  X --> W
```

图中控制面、执行器、数据库、观测、代理为逻辑职责，不预设独立微服务数量。实际平台 API、数据库、执行器不可直接作为受管项目业务访问入口。管理面访问限制单独设计。V1 平台与受管应用在同一主机故共享故障域，**不承诺主机故障时高可用**。

## 3. 核心职责

| 职责 | 内容 | 对应 PRD |
| --- | --- | --- |
| Web UI | 项目交互、任务/运行状态、日志及双主题；不直接控制主机 | F-01～F-12 |
| 控制面 API | 身份、授权、项目及配置、任务创建、发布记录、域名/备份申请、审计 | F-01/02/05/07/08/09/10 |
| 持久化存储 | 稳定项目 ID、环境、配置版本、受管资源、任务步骤、状态、发布版本、事件/审计 | F-02/05/08/10 |
| 任务执行器 | 作业获取与租约、预检、获取指定 commit、构建、更新、健康检查、记录结果、恢复核对 | F-03/04/05/08 |
| Docker 适配 | 限定 Compose 子集、项目资源归属、服务操作、容器状态和日志 | F-03/04/06/12 |
| 访问入口 | 验证域名、路由冲突、更新代理、证书状态 | F-07 |
| 观测与恢复 | 资源/健康采集、事件去重、日志保留、备份恢复记录 | F-06/09/10 |
| GitHub 集成 | 仓库授权和 commit 固化；P1 事件验证/去重 | F-02/11 |

不把 API 暴露为任意 Shell 命令执行器。执行模块接收经过验证的结构化任务，外部接口不直接接受可任意拼接执行的 Docker 命令。

## 4. 部署执行闭环

```mermaid
sequenceDiagram
  participant U as Web
  participant A as API
  participant DB as PostgreSQL/任务存储
  participant E as Worker
  participant G as GitHub
  participant D as Docker
  U->>A: 确认部署
  A->>G: 核验授权并解析 commit
  A->>DB: 保存配置快照、任务及冲突约束
  A-->>U: 任务 ID / 已受理
  E->>DB: 领取任务与租约
  E->>G: 获取固定 commit
  E->>E: 预检、限定 Compose 声明
  E->>D: 构建或拉取、更新所属资源
  E->>D: 核验实际运行与业务健康
  E->>DB: 日志、步骤、发布记录及最终状态
  U->>A: 查看任务/续读日志
  A-->>U: 持久化结果
```

- 任务创建用数据库事务确保配置快照与任务可靠关联；设计请求幂等键、项目/环境互斥、全局容量限制。
- 执行任务持有租约/心跳与执行身份；租约失效不等于可无条件重复执行，可能已产生主机副作用。平台重启后先核对实际容器、版本与任务步骤，再做安全重试或等待人工处理。
- 应用部署不是可简单全部回滚的数据库事务。构建阶段失败应保留旧运行实例；切换后失败记录真实状态，不宣称零停机或自动恢复所有数据。
- 版本记录固定 commit、应用制品标识（如唯一标签/内容摘要与保留引用）、配置版本及核验结果；不可用分支最新源码假冒历史版本。数据库迁移与数据恢复单独评估。
- 实时日志建议使用 HTTP SSE 与断线游标，持久化存储为真实来源；SSE 断开不取消任务。日志脱敏、容量与采集频率限制及阶段错误摘要是必要条件。

## 5. Docker / 凭证安全边界

Docker 官方文档明确指出控制 Docker daemon 具有强主机能力；普通 Docker 容器隔离不足以承诺安全运行不可信构建。[Docker Engine security](https://docs.docker.com/engine/security/)

因此首版以可信项目为前提且需做架构验证：

- Web UI/API 不直接持有 Docker socket；最小化持有主机级 Docker 能力的执行器范围，内部通信需鉴权、限定任务结构与资源归属；执行器仍是高风险组件，不因拆进程自动安全。
- 平台与项目使用不同的稳定资源标识。使用 Compose 项目名隔离资源命名，结合实际 labels、网络、volume、端口校验，不认为项目名本身足以限制危险配置。[Compose project name](https://docs.docker.com/compose/how-tos/project-name/)
- 建立 Compose 支持矩阵：允许项目内正常服务、构建、镜像、网络、命名卷、健康检查；拒绝或明确处理 privileged、Docker socket 挂载、任意主机路径挂载、host 网络、固定全局资源、跨项目共享与未授权端口映射等。校验有效解析结果和构建上下文，不能只检查文本关键词。目录、参数、凭证、文件权限、日志均需防越界；构建仍须信任源项目。
- GitHub 私有仓库优先评估 GitHub App 安装授权（限定仓库/必要只读权限、短期安装令牌用于获取代码），新建授权和续期方式待详细 ADR。可在本地阶段使用明确、最小范围的凭证做方案验证，无长期全权限令牌、无向日志或镜像泄露。官方参考：[installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)、[installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)。
- 平台配置与用户应用配置分离；敏感字段不返回明文、不进日志/镜像/仓库，密钥管理（加密、权限及备份恢复）在安全 ADR 确认。
- 平台数据库、受管数据库及执行器接口不直接暴露公网；生产管理面通过受控访问入口。保留操作审计与备份；应用构建须限制资源，避免挤占平台自身。
- 同机单点故障是已知局限。真正上线前执行权限边界、安全检查、磁盘/资源压力、重启和隔离恢复演练，未验证不称为生产就绪。

## 6. 技术选型决策清单（部分已确认）

| ADR | 主题 | 推荐 | 替代/理由 |
| --- | --- | --- | --- |
| ADR-001 | Web 前端 | **已确认** React + TypeScript + Vite + Ant Design，双主题语义变量 | Vue 3 + TypeScript + Vite 亦适合；选择熟悉栈降低一次性学习和架构成本；SPA 不依赖 SEO |
| ADR-002 | API 与 Worker | **已确认** NestJS + TypeScript，模块化单体 API 与独立 Worker，共享领域定义 | Spring Boot（更贴近国内 Java 岗位生态，但需要额外掌握 Java/JVM）；Go（部署执行工具适用，用户需学习新语言）。不因 AI 自动生成代码选择难以审核的栈 |
| ADR-003 | 平台数据库与数据访问 | **已确认** PostgreSQL 持久化优先；TS 方案可选择 Prisma 或其他成熟访问方式，迁移与事务方案验证后定 | 避免引入业务所不需的第二种主存储；持久化任务、配置、版本、审计 |
| ADR-004 | 任务队列 | 先评估 PostgreSQL 持久化作业库（按选定后端语言），数据库租约/幂等能力及恢复 PoC | Redis + 成熟队列在吞吐或功能确有需求时评估；不自行实现通用分布式队列，避免为单机并发预先增服务 |
| ADR-005 | Docker 控制 | Compose CLI 适配与归属校验；限定参数和有效配置 | Docker API 可用于观测和限定服务操作；接口选择与兼容测试在架构细化决定 |
| ADR-006 | HTTP 接入 | Caddy 作为反向代理/TLS 候选 | Nginx + ACME 工具；Caddy 可在符合 DNS/网络等条件时自动管理 HTTPS，[官方文档](https://caddyserver.com/docs/automatic-https)，PoC 验证配置更新、路由隔离、证书和回退 |
| ADR-007 | 代码/日志实时反馈 | RESTful 为主、复杂操作/查询 POST、ID 参数规范（已确认）；SSE 部署日志候选（状态查询/恢复） | 评估轮询降级；非必要不引入 WebSocket |
| ADR-008 | 工程形态 | 单仓库、Web/API/Worker 和共享接口定义，Docker Compose 安装 | Java 方案仍可单仓库，使用各自构建工具；不强制所有组件共享语言 |
| ADR-009 | 运行观测 | Docker/主机基础指标、健康探测、结构化事件与日志，接入后续外部可观测工具 | 不预先自研通用时序库或引入完整大型监控栈 |
| ADR-010 | 交付与测试 | 单元、集成、端到端和 Docker 沙盒/测试主机验证；GitHub Actions CI；云端发布采用受控构建制品 | 不把自动部署受管应用与 DeployDock 自身 CI/CD 混为一谈 |

ADR-001、002 的栈和架构形态、ADR-003 的数据库方向以及 ADR-007 的 HTTP 方法和参数规范已确认；其它推荐及 ORM 等细节待验证，不等于最终版本。具体框架、依赖版本、包管理器、ORM、任务库、认证/代理实现和支持矩阵须在 ADR 中核对现行官方文档、PoC、兼容性及维护状态；能简化就简化。

## 7. 详细设计文档（设计基线）

- [系统与安全设计](./system-design.md)：运行拓扑、模块职责、资源隔离、配置、身份、入口、观测、备份。
- [部署执行引擎](./deployment-engine.md)：异步任务、并发、幂等、持久化、制品和中断恢复。
- [数据模型](./data-model.md)：实体、约束、事务、索引和保留。
- [API 契约](./api-contract.md)：REST/SSE、身份、预检、操作语义和接口清单。
- [ADR 与验证计划](./adr-validation.md)：已批准决策、候选依赖、PoC、里程碑和工程门槛。

## 8. 评审结论与下一阶段

2026-12-20 负责人接受详细架构设计并完成本轮评审，确认 RESTful 为主、复杂业务操作和必要复杂查询可用 POST；资源 ID 放 Path、筛选参数放 Query、业务内容及关联 ID 放 Body。详见 [API 契约](./api-contract.md)。本轮评审确定的是设计基线，不是技术实测结果。Prisma、pg-boss、Caddy、GitHub App、认证与工程建议及依赖版本等继续按 ADR/PoC 确定；未锁定服务器规格、云厂商及未实测指标。

下一阶段 M0 ：先按 [验证计划](./adr-validation.md) 拆分可验收任务，完成基础工程与对应技术验证，依据实测修订候选决策后再推进 M1。不得在 M0 未通过相关门槛之前直接实现对应生产业务能力，不配置或购买未经授权的真实生产资源。PR 由负责人审查合并；本次没有创建业务代码或执行 PoC。

# DeployDock 系统与安全设计

版本 0.2 · 2026-12-20 · 详细方案待评审及 M0 验证。依据：[PRD](../product/prd.md)、[架构总纲](./architecture-proposal.md)。

## 1. 部署形态

首版一个平台实例管理一个 Linux Docker 主机，个人可信项目。开发在 Mac 上使用 Docker Desktop 或 Linux VM；涉及宿主机路径、Docker 权限、网络和重启恢复的验证必须补做 Linux VM/真实测试主机实验，不把 Mac 的行为等同 Linux 生产。生产与开发数据库、凭证、项目实例完全分开。

```mermaid
flowchart LR
  Admin[管理员] --> Proxy[反向代理 / HTTPS]
  Visitor[业务访问者] --> Proxy
  subgraph Host[单台 Linux Docker 主机]
    Proxy --> Web[Web 静态资源]
    Proxy --> API[NestJS API]
    API --> PG[(平台 PostgreSQL)]
    Worker[NestJS Worker 独立进程] --> PG
    Worker --> GitHub[GitHub]
    Worker --> Docker[Docker daemon / Compose]
    Worker --> Proxy
    Docker --> AppA
    Docker --> AppB
    subgraph AppA[项目 A]
      A[入口应用] --> AD[(应用数据库 / 数据卷)]
    end
    subgraph AppB[项目 B]
      B[入口应用] --> BD[(应用数据库 / 数据卷)]
    end
    Proxy --> A
    Proxy --> B
  end
```

| 组件 | 进程/容器 | 持久化 | 权限 |
| --- | --- | --- | --- |
| Web | React SPA 静态制品 | 无业务状态 | 仅通过 API |
| API | NestJS HTTP 进程 | 平台 PostgreSQL | 无 Docker socket、无任意命令执行；有限数据库角色 |
| Worker | NestJS standalone 进程，独立容器/服务 | 作业、工作目录、生成配置及日志 | 独占必需 Docker 控制权限，受约束任务；高风险组件 |
| PostgreSQL | 独立容器 | 专用数据卷 | 仅平台内部网络；数据库/迁移/备份角色分离 |
| Proxy | Caddy 候选 | 配置与证书数据卷 | 仅配置管理通道、入口网络；管理 API 不对公网 |
| 应用 | 独立 Compose project | 项目专用命名卷 | 不接触平台数据库、控制接口和其它项目默认网络 |

平台用自己的 Compose 发布包安装、更新，项目工作目录与平台安装目录分离，稳定系统前缀不允许用户自定义覆盖。Docker 主机上保留平台控制资源、应用工作空间、制品、必要元数据、代理数据及数据库卷的真实路径。Worker 的容器路径和宿主机路径映射须在 M0 实测，不能让 Docker daemon 误解析容器内的文件路径。无公网 PostgreSQL、无公网 Docker API、无对公网的内部 worker API。单机没有主机级高可用，生产必须有离机备份和可恢复安装包。

## 2. 控制面模块化

| 模块 | 职责、边界 | 首次里程碑 |
| --- | --- | --- |
| Auth | 一次性管理员初始化、会话、权限 guard | M1 |
| Projects / Config | 项目、环境、版本化配置、归档、配置检查 | M1 |
| Source | GitHub 仓库身份、授权状态、解析 commit、凭证引用；不承担构建 | M1 |
| Targets | 单一目标、预检、容量、观测快照 | M1 |
| Deployments / Jobs | 接收请求、生成任务、状态转换、冲突、查询、审计；不直接执行 Docker | M1 |
| Releases | 制品身份、成功版本、当前与目标版本、回滚可行性 | M1/M2 |
| Runtime | 服务状态、受限操作请求、运行日志 | M1/M2 |
| Ingress | 域名及入口期望配置、DNS/证书/路由状态 | M3 |
| Backup | 支持的备份、校验和隔离恢复作业 | M3 |
| Ops / Audit | 健康和事件、通知、日志及操作审计 | M2/M3 |
| Webhooks | GitHub 事件认证、去重、共享部署通道 | P1 |

控制器只做 DTO、授权与 HTTP 映射；应用服务负责任务和事务；领域逻辑处理状态及约束；适配器实现 Git、Docker、代理、数据库。模块通过公开 service/接口协作，禁止跨模块任意修改数据、循环依赖、在 HTTP controller 调 shell。共享 contracts 不含 ORM 实体、秘密或 Docker 适配器。Worker 只复用必要的 domain/contract 与 adapter，不启动公网 HTTP Server。观测和调度可在 worker 独立循环，构建与观测不会互相永久阻塞。

## 3. Web 工程设计

React + TS + Vite + Ant Design（已确认），建议 React Router、TanStack Query、Ant Design Form、少量本地 UI state；只有跨页面客户端状态确有必要时才引入状态库，不用 Redux 重复缓存服务器状态。按 feature 拆分 routes/pages、components、api、model、hooks；统一 API client 处理会话、错误、分页；OpenAPI 生成/检查对接类型。可复用任务状态 timeline、日志查看器、健康标识、确认对话框，避免提前封装全功能 CRUD 框架。平台界面浅色/深色/跟随系统使用 Ant Design 主题 token 加少量语义 CSS variables。真实状态、未知/过期、空数据分别展示；日志长列表采用增量分页、有界缓冲与虚拟化，禁止直接渲染原始 HTML/ANSI 控制序列。服务端状态复用 query cache；SSE 连通、断线、续读由同一 hook 封装；任务取消不由 UI 卸载触发。

## 4. 可信代码与 Compose 运行边界（F-04 / T-16 / T-21）

只运行管理员明确授权且信任的源码和镜像。Compose 项目名不是安全沙箱；Docker socket 具备强宿主机权限，Worker 风险不能靠容器化消除。参见 [Docker security](https://docs.docker.com/engine/security/)、[Compose trust model](https://docs.docker.com/compose/trust-model/)、[Compose config](https://docs.docker.com/reference/cli/docker/compose/config/)。可行性为 M0 阻断验证。

| 支持矩阵（候选） | 明细 |
| --- | --- |
| 支持 | services、固定工作树下 Dockerfile/local context、image、environment、受控 depends_on/healthcheck、项目专用 network/volume、内部端口、资源限制、restart |
| 有条件 | env_file 仅工作树允许路径且不直接泄密；构建与外部镜像受可信来源、资源与可复现性约束；一次性迁移服务需显式声明、记录兼容性及结果 |
| V1 拒绝 | privileged、device、任意 host bind mount、Docker socket、host network/pid/ipc、危险 cap/security_opt、外部 volume/network、容器固定全局名称、外部/任意构建上下文、include/extends、未知或未支持字段、任意宿主端口发布、用户自定义平台资源标签 |

解析前限制文件尺寸、YAML 别名/深度、相对路径与符号链接逃逸；先校验原始声明（阻止 include/extends、未批准文件读取等），再用受控环境变量执行 compose config，校验规范化结果与所有实际资源路径，生成平台管理用配置，不修改仓库源码。禁止把原始解析输出保存为可下载文本（可能含秘密）。Docker 子进程通过 argv 调用、固定工作目录与最小化环境，限制时长、输出、并发；不拼接 shell 字符串。拒绝任意主机代码入口；Dockerfile 即使通过静态检查仍可能不可信，禁止把平台凭证、Docker 控制权、平台配置传给构建或应用；必要运行秘密仅按配置注入指定服务。默认不支持任意 build secret；容器环境变量不是对主机管理员的保护。

每个项目环境生成不可变 Compose project key、隔离目录、网络和持久卷；服务资源校验稳定项目标识、目标、实际 Docker id/labels、资源记录，不能只信任用户标签。限制卷驱动/options，拒绝全局 name 或会映射 host 的声明。默认项目业务网络隔离；每个公开入口由 Worker 管理独立 ingress 网络，仅附着该项目入口服务与 Proxy，禁止任意服务加入。代理面向具备网络连通的进程，需验证默认路由、网络加入和别名不串项目，Proxy 不转发受管应用至管理端口；不承诺敌对租户隔离。若 M0 证明网络拓扑不可行，评审仅回环端口绑定、主机防火墙及本地代理方案，不直接放开任意端口。所有运维操作仅作用经过归属核对的资源；默认禁止 down -v、全局 prune、自动删除用户卷或备份。

## 5. 身份、授权与秘密

- 单管理员：安装阶段通过本机 CLI/短期单次初始化凭证建立账户，状态写入事务，退出初始化后公开路径关闭；无默认弱密码。候选 Argon2id 密码哈希，服务端数据库会话，cookie HttpOnly/Secure（生产）/SameSite，写请求 CSRF + Origin 检查；登录限速、会话轮换、过期撤销。前端 route guard 只是交互辅助。
- 公网生产管理入口与应用访问入口分开域名；推荐管理入口仅通过可信网络/VPN/访问策略可达，具体方式在 M3 确定。即使入口受网络限制，API 仍鉴权。
- GitHub App 安装授权候选：由用户创建/安装 App，授予选定仓库 Contents/Metadata 最小读取权限，后端凭安装身份申请短期 token，必要时额外限制仓库；公有项目无需私有凭证。撤销后阻止后续取码，但不删除已部署应用。令牌只在内存/受控临时文件提供 Git credential helper，不放 URL、进程日志或镜像层；不持久化临时 token。P1 再增加 push webhook 验签。参见 [GitHub 官方文档](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)。
- 配置值分普通字段与秘密引用；秘密版本密文经认证加密（候选 AES-GCM，独立随机 nonce，绑定记录/版本的附加数据）。master key 经宿主机权限保护、在数据库外；密钥版本、轮换与备份单独记录；API 只返回掩码/已设置状态。运行期注入应经过 Worker 最小权限且临时文件权限 0600、清理可靠；日志脱敏仅是降低泄露风险，不能保证任意第三方程序输出无秘密。部署期间禁止打印整个环境/解析结果。
- 审计覆盖授权、变更操作、部署/回滚/启停、域名、备份和初始化/登录。审计只记身份、资源、结果、请求 ID 和脱敏摘要；错误响应不返堆栈或真实路径/凭证。迁移账号不作为常驻应用数据库账号；备份/恢复访问另行控制。

## 6. 访问入口、HTTPS（F-07）

Caddy 候选统一监听 80/443，按批准域名路由到入口服务内部端口；管理面同源静态文件和 /api/v1。域名规范化/唯一约束、保留管理域名、禁止随意反代 URL 和任意主机；用户自行配置 DNS A/AAAA，检测解析和端口、证书状态、外部 HTTPS。证书存持久卷，限制签发重试频率；本地使用受控 localhost/测试域名，不假装获得公网证书。

代理管理员通道候选 Unix socket 独立受限卷；M0 必须验证支持和文件权限、对容器网络隔离有效。更新用完整候选配置校验、全局互斥、revision CAS、提交及实际配置校验；[Caddy API](https://caddyserver.com/docs/api) 的 load 替换配置，不能直接接受用户片段。持久化最后有效版本；提交失败不覆盖其他域名，若外部调用成功但数据库未记录，先读取实际 revision 并核对再处理。配置加载不承诺应用切换零停机。

## 7. 观测、容量与备份

Worker 轮询 Docker inspect/stats/事件与限定健康探针，将采集值、采集时间与失败原因持久化；服务状态与部署状态分开，建议 15 秒采集、60 秒过期（试验调优）。健康探针只能指向该项目明确入口服务/端口，不允许用户输入任意可访问内网 URL；校验重定向、限制时间/大小。主机 CPU、内存、磁盘采集需评估只读受限主机指标方式，不把 / 挂载到 API；无数据显示 unknown。运行日志限定容器 ID、时间、行数、字节和权限。事件按对象+事件类型 dedupe，异常发生/持续/恢复；通知异步、失败可查，候选 email/webhook 后审。平台自身结构化日志含 request/job ID，独立 liveness/readiness；数据库/队列不可用时 API 不能假装受理。

对 PostgreSQL 项目应用提供明确版本兼容的逻辑备份及校验（候选 pg_dump/pg_restore）；避免通过普通文件直接复制运行中的数据库卷。恢复以新隔离数据库/卷为默认，读数据和业务验证后才决定切换；无一键覆盖生产。平台 PostgreSQL、密钥、入口配置、证书数据与恢复安装信息独立备份，密钥与加密备份分开放置；离机加密存储、校验、保留策略、权限和恢复手册 M3 确定。资源预算保留平台容量；构建时限、并发、磁盘阈值和有界日志，空间不足拒绝新任务，不自动删除业务数据。当前版本及至少一个已验证历史发布保持恢复制品，实际数量随容量评估。明确共享主机故障风险、备份滞后和恢复时间；RPO/RTO 待实测。

详见 [执行引擎](./deployment-engine.md)、[数据模型](./data-model.md)、[ADR 验证](./adr-validation.md)。

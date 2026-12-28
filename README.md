# DeployDock

**自托管应用交付与运维平台（Self-hosted Application Delivery & Operations Platform）**

From Code to Production.

## 项目定位

DeployDock 旨在为个人开发者及小型团队提供统一的应用交付与运行管理入口，覆盖从代码到生产环境的应用生命周期。

## 项目状态

产品、UX 和技术架构设计已评审合并（PR #2、#3、#4）。当前进入 M0 架构验证与工程初始化阶段，尚未实现业务功能。所有架构实验结果及工程验收以真实测试证据为准；精确候选技术版本待验证。

## 协作原则

- 重要产品与技术决策在仓库中记录并进行版本管理。
- 功能与文档变更优先通过独立分支和 Pull Request 提交。
- 主分支的合并由项目负责人审核确认。

## 研发入口

- [产品 PRD](docs/product/prd.md)
- [UX 设计](docs/ux/ux-design.md)
- [架构基线](docs/architecture/architecture-proposal.md)
- [API 契约](docs/architecture/api-contract.md)
- [工程研发规范](docs/engineering/engineering-standards.md)
- [M0 研发计划](docs/engineering/m0-plan.md)
- [AI 协作规则 AGENTS.md](AGENTS.md)

实施按 GitHub Issue → 独立分支 → 测试与证据 → Pull Request → 负责人验收合并推进。本地安装、启动及验证命令由 M0-01 工程初始化后补齐，不在尚未有代码时提供假定可运行的命令。

## 本地开发（M0-01）

需要已有 Node **22.19.0**、pnpm **10.20.0**、Docker Engine/Desktop 与 Compose。`.nvmrc` 和 `packageManager` 固定本次验证版本；如果缺少工具，请按各工具官方说明安装，不要通过本仓库脚本全局安装。精确依赖、许可证、兼容依据与验证限制见 [M0-01 报告](docs/engineering/poc/m0-01.md)。

```sh
pnpm install --frozen-lockfile
cp .env.example .env # 仅首次，已有 .env 时不要覆盖
pnpm db:up
pnpm dev
```

访问 <http://127.0.0.1:5173>。Web、API 均只监听 `127.0.0.1`；Worker 不监听 HTTP、不持有 Docker socket、不消费任务。开发 PG 使用专用 Compose 项目 `deploydock-m0-01` 和卷 `deploydock-m0-01_pgdata`，首次运行前确认此名称未被其它开发副本使用。示例密码仅为本地开发占位，不可用于生产。

三个应用也可在三个终端分别启动，按 Ctrl+C 独立停止：

```sh
pnpm --filter @deploydock/web dev
pnpm --filter @deploydock/api dev
pnpm --filter @deploydock/worker dev
```

根 `pnpm dev` 仅启动三个应用；PG 必须先通过 `pnpm db:up` 启动。API/Worker 使用 Node `--env-file` 读取根 `.env`；Web 的 Vite 配置仅使用端口字段，不将数据库配置注入浏览器。API/Worker 的 `dev` 使用 Node watch，源码变更会重启并释放原连接。

### 环境变量

| 变量                       | 必需 / 默认值  | 说明                                                   |
| -------------------------- | -------------- | ------------------------------------------------------ |
| `DEV_PG_PASSWORD`          | Compose 必需   | 本地 PG 密码；与两个 URL 一致，特殊字符在 URL 中需编码 |
| `DEV_PG_PORT`              | 可选 / `55436` | 只发布到本机；修改后同时更新两个连接 URL               |
| `API_DATABASE_URL`         | API 必需       | 独立 PostgreSQL URL，无隐式生产默认值                  |
| `WORKER_DATABASE_URL`      | Worker 必需    | 独立 PostgreSQL URL，M0 指向同一专用测试库             |
| `API_PORT`                 | 可选 / `3100`  | 1024–65535；API 与 Vite 代理共同使用                   |
| `WEB_PORT`                 | 可选 / `5173`  | 1024–65535；占用时失败，不自动换端口                   |
| `WORKER_CHECK_INTERVAL_MS` | 可选 / `5000`  | 1000–60000；前一次检查完成后才开始下一次计时           |

修改 `.env` 后重启对应进程；不要把秘密命名成 `VITE_*`。环境缺失/无效时进程以失败状态结束，输出脱敏错误。每次 PG 查询仅 `SELECT 1`，连接与查询超时各 1.5 秒，每进程最多两个连接。不创建业务 schema；`pg` 只为本次连通性检查使用，ORM 决策留 M0-03。

### 检查与构建

```sh
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test` 是不依赖 Docker 的真实单元/HTTP smoke 测试：API 启动临时 HTTP 服务，PG 探针在单元测试中替换为可控依赖；真实数据库检查见下一节。`pnpm format` 可格式化本次工程文件，不重写既有架构/产品/UX 基线。

独立构建使用 `pnpm --filter @deploydock/<web|api|worker> build`（替换为单个应用名）。构建后可运行 `pnpm --filter @deploydock/api start` 和 `pnpm --filter @deploydock/worker start`；先停止相应 dev 进程。Web 产物位于 `apps/web/dist`，`pnpm --filter @deploydock/web preview` 仅预览静态构建，**不代理健康接口**；联调请使用 `web dev`，正式同源托管与反向代理尚未实现。

### 真实 PG 故障与恢复检查

启动三个应用后执行：

```sh
curl -i http://127.0.0.1:3100/health/live
curl -i http://127.0.0.1:3100/health/ready
pnpm db:stop
curl -i http://127.0.0.1:3100/health/live
curl -i http://127.0.0.1:3100/health/ready
pnpm db:up
curl -i http://127.0.0.1:3100/health/ready
```

预期：开始均 200；停库后 live 仍 200、ready 503 且仅返回 `status/code`，Web 在下次轮询（5 秒）或“重新检查”后显示不健康；恢复同一 PG 和卷后 ready 200。Worker 日志对应 `ok → unavailable → ok`。仅停止 Worker 时 API 仍可响应。

清理只需停止三个应用，再运行 `pnpm db:stop`；保留 PG 容器与持久卷供恢复，禁止使用全局 prune 或删除其它项目数据。不要运行 `down -v`。变更 PG 密码不会自动变更已有卷内账号，遇到认证失败请核对最初创建卷时的开发配置，不删卷解决。

端口占用时在 `.env` 选择未用端口；Docker 不可用时先启动已有 Docker 环境；没有独立 PG 时将真实依赖验证记为 BLOCKED。浏览器“未知”表示网络失败/无效响应，不能当作数据库已确认不健康。当前没有登录、业务 API、部署、生产发布或完整 Linux 验证。

## M0-02 Docker PoC（显式运行）

`packages/docker-poc` 与日常 API/Worker 启动分离，仅运行仓库自有可信 fixture。
先阅读 [PoC 报告与前置条件](docs/engineering/poc/m0-02.md)。Mac 当前必须已使用本地 Docker Desktop `desktop-linux`；脚本不会切换全局 context。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm poc:docker
```

最后一条会构建并启动本轮新 runId 的两套 HTTP + PG，无宿主端口；验证后仅停止自有容器，保留数据卷、网络、镜像和临时证据目录。失败/unknown 不自动重放，不接管旧 run，不清理现有项目。报告保留 Mac 阶段证据，并在 §7 补充已授权 Ubuntu ARM64 的权限、路径映射和管理网隔离实证。Linux 使用单独的显式 Worker 测试入口，见下方；不会改变日常开发启动配置。

Linux 补验只适用于负责人已授权的 `deploydock-test` 专用 VM。按 [报告 §7](docs/engineering/poc/m0-02.md#7-linux-补验2026-12-23) 检查环境后，先构建 PoC，再打包公开 fixture 与所需依赖：

```sh
pnpm --filter @deploydock/docker-poc build
node packages/docker-poc/scripts/package-linux.mjs
```

将输出的 archive 通过已有 SSH 配置传到 VM 的新 `bundle-*` 目录，然后在 VM 中执行包内 `run-on-vm.sh`。它检查主机/架构/磁盘，创建新 runId，使用非 root Worker、专属工作目录和明确授权的 Unix socket；不开放 Docker TCP、不操作 Mac Docker。执行命令及只读收尾核对见报告。脚本不是通用远程部署工具，失败后不得重放同一 run，所有数据卷默认保留。

## M0-03 PostgreSQL 队列 PoC（显式运行）

独立服务端 `packages/queue-poc` 验证 Prisma 事务、部分唯一索引、CAS/epoch、pg-boss 与 outbox，以及真实子进程故障恢复；不接入正式应用。请先阅读 [M0-03 报告与复跑步骤](docs/engineering/poc/m0-03.md)。

在授权 `deploydock-test` VM 的新 `source-*` 目录安装、构建后执行 `sh tests/fixtures/m0-03/run-on-vm.sh`。每次创建专属 PostgreSQL 容器、固定回环端口、数据库、网络及数据卷；实验会停止/恢复本轮数据库，结束时只停止自有容器并保留数据。不得在现有开发数据库运行迁移或故障注入。普通 `pnpm test` 仅执行无数据库单元测试，不能替代真实PG验收。

## M0-04 中断恢复与制品回滚 PoC（显式运行）

`packages/docker-poc/src/recovery` 复用资源归属检查，在专用 Linux VM 上使用真实 Compose 和独立 PostgreSQL 验证 intent 断点、控制库暂停、状态核对及固定制品回滚。禁止在 Mac Docker 或现有项目上运行；入口每次创建新 run，收尾停止自身容器并保留数据卷。详见 [M0-04 报告、故障矩阵与复跑步骤](docs/engineering/poc/m0-04.md)。CI 不代替 VM 真实故障实验。

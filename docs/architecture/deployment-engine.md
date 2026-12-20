# DeployDock 部署执行引擎设计

版本 0.2 · 待评审/PoC · [PRD F-03/04/05/06/08/09/12](../product/prd.md) · [系统设计](./system-design.md)

## 1. 异步任务架构

所有改变主机状态的操作统一为结构化 job：DEPLOY、ROLLBACK、START、STOP、RESTART、ROUTE_APPLY、BACKUP、RESTORE_ISOLATED 及受限清理（后续）。队列不承担业务真相，PostgreSQL 的 jobs、steps、events、releases 和实际 Docker 观测才承担。M1 先部署/取消/重试，M2 服务管理和应用回滚，M3 入口/备份，P1 webhook 仍用同一作业通道。

建议 pg-boss（Node + PostgreSQL）作持久化调度库，须验证事务、重启和重复消费语义；不写通用消息系统，不先引入 Redis。使用事务 outbox 避免业务记录和队列发送之间的双写丢失；若验证选定库能在同一数据库事务中安全提交，可简化 outbox（另记 ADR）。队列 payload 仅 jobId/schemaVersion；Worker 按 jobId 重新读取已授权的不可变输入，不能执行队列任意命令。队列消息 ack 不是业务成功。

```mermaid
sequenceDiagram
  participant U as Web
  participant A as API
  participant P as PostgreSQL
  participant Q as Dispatcher/Queue
  participant W as Worker
  participant D as Docker
  U->>A: 确认 preflightId + Idempotency-Key
  A->>P: 事务: 幂等/冲突、job、outbox、audit
  A-->>U: 202 jobId
  Q->>P: 投递未发送 outbox
  Q->>W: jobId（可能重复）
  W->>P: CAS claim + epoch/lease
  W->>W: 获取固定 commit / 校验 / 构建
  W->>P: 记录待产生外部副作用标记
  W->>D: 更新所属 Compose 服务
  W->>D: inspect / health
  W->>P: 保存实际证据、release、job 结果
  U->>A: GET job / SSE 续读
  A-->>U: 步骤和持久化日志
```

## 2. 输入、创建事务及并发

- 预检通过后返回限时 preflightId、固定 commit SHA、配置版本、目标、风险/计划摘要；用户确认的是实际 SHA 而不是可移动 branch。预检不是授权永久有效：执行前重新核验仓库授权、目标和本地资源，不重解析到最新 commit。SHA 消失或配置/必要凭证不可用则明确失败。任务创建无需等待构建，正常请求受理 p95 候选 2s（PRD N-03，预检可独立异步/有界超时）。
- Idempotency-Key 由客户端生成，每次独立用户意图一个 key；服务器按 actor/operation/key 约束唯一，保存规范化请求摘要和响应 jobId。相同 key 相同请求返回同一 job，参数变化返回 409；网络重试使用原 key。即使不同 key 同时部署也要数据库约束，不能只依赖按钮 disabled。
- jobs 对同一个 environment 的互斥写操作设置 active partial unique index（Queued/Running/ReconciliationRequired）；API 事务中插入 job + outbox + 审计，冲突时返回活动 job。入口变更走同样环境锁并额外持有全局 proxy revision 锁；备份需与会改变其数据源的 job 协调。首版部署/构建/有副作用的执行全局默认串行（1）；读观测另循环，不阻塞日志和健康查询。队列并发数之外仍需平台单执行器约束，禁止启动第二实例同时控制主机。
- outbox 扫描重投、投递后标记成功；任意崩溃可能重复消息，claim 用状态和 version CAS，非 Queued 不执行。重试 outbox 使用有界退避；长时间失败生成内部事件。队列库存与业务库存可核对补投，不默认清空数据库排队任务。
- Worker claim 得到 execution epoch/fencing token、owner、heartbeat_at、lease_until，所有写回需匹配 epoch 和状态。心跳超时可以进入待核对，但 **不代表上一 Docker 命令已停止**。禁止 lease 超时直接启动第二次 Docker 写操作；不承诺主机副作用 exactly-once。

## 3. 状态机

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Running
  Queued --> Cancelled
  Running --> Succeeded
  Running --> Failed
  Running --> Cancelled
  Running --> ReconciliationRequired
  ReconciliationRequired --> Succeeded
  ReconciliationRequired --> Failed
  ReconciliationRequired --> Cancelled
  Succeeded --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

- Queued: 已落库，尚未开始。Running: 已领取且有执行身份证据；step 状态 pending/running/succeeded/failed/skipped/cancelled/unknown。Succeeded: 所需步骤完成且当前实际服务验证通过；Failed: 已确认失败及实际影响范围；Cancelled: 确认真正终止；ReconciliationRequired: 进程、Docker 状态或外部副作用不确定，保持互斥锁。
- 步骤保存开始结束时间、状态、错误类别、影响范围与证据摘要。不用人工估算百分比；UI 显示阶段和实际耗时。终态不可再运行，重试/回滚新建 job，关联原 job/release。
- 排队取消通过 CAS 与 claim 竞争；已领取时记录 cancel_requested_at，安全阶段（如取码或构建）向实际进程发终止请求并等待确认，退出后才记录取消。DEPLOY/迁移/代理提交/恢复等副作用进行中拒绝直接取消或要求待核对。关闭浏览器不会取消。
- 常规重试只复制相同 commit/configVersion/secret version reference；当前权限变化、已撤销/销毁秘密、历史制品被回收需阻止，不能偷偷替换配置。用户选择新配置/最新 commit 则新部署而非历史重试。

## 4. 部署流水线

| Step | 行为 | 失败处理 |
| --- | --- | --- |
| PRECHECK | 检查授权、目标、资源容量、冲突、配置快照 | 不变更已运行服务 |
| FETCH_SOURCE | 受控临时目录，GitHub 精确 SHA；只支持允许 host，禁任意协议、未支持 submodule/LFS，验证 checkout 哈希 | 记录授权/网络/commit 错误 |
| VALIDATE_COMPOSE | 原始与有效模型校验，生成受控 Compose；核对现有资源及卷 | 报具体字段/原因，不泄露秘密 |
| BUILD_PULL | 构建或获取应用镜像、绑定唯一制品 ID/内容摘要；数据库等外部镜像解析 digest，平台不升级未同意的数据服务 | 不触碰旧运行容器；保留失败日志 |
| PREPARE | 检查资源归属和配置/秘密引用，形成受控配置；持久卷身份稳定，迁移与回滚兼容策略明确 | 不执行应用切换 |
| APPLY | 持久化副作用前标记及期望资源，再按生成配置创建/更新；不得隐式重新构建/拉取不同镜像 | inspect 实际容器、卷、版本；不明则待核对 |
| VERIFY | 检查必要依赖、Docker health、应用入口限定探针；一次性服务成功退出；有限超时重试 | 确认不健康或未知；不能宣称旧版本仍健康 |
| RECORD | 事务提交 release、期望/观察版本、结果、摘要及审计 | 如 Docker 已变更但事务未完成，待核对 |

制品保存 image ID/digest、私有本地唯一 tag、服务对应关系、锁定配置和流水线版本；Compose 执行必须使用准备好的制品、禁止隐式 build/pull 改变本次版本，以实际 inspect 校验。首次部署也只允许明确业务健康检查；未配置健康检查不能显示健康。已验证 release 不代表当前一直健康；更新后独立观测。构建故障不切换旧应用，更新失败可能部分切换，不自动假设恢复。迁移命令由源码明确声明而不是平台拼接，M1 先支持清晰、与现有数据兼容的方案；破坏性数据库迁移不得自动运行，M2/M3 补验证与备份门槛。

## 5. 崩溃恢复与副作用一致性

数据库事务不能包住 Git/Docker/代理外部操作。每个有副作用步骤先落盘 intent（job/epoch、资源标识、期望制品及操作类型、时间），执行后记录观察证据；若数据库不可用则不启动新修改操作。Worker 使用有限超时、可追踪子进程组/容器运行身份、退出信号与日志；shutdown 停止领取，尽可能等待安全步骤结束。进程退出不代表 daemon 正在执行的操作立即停止。

恢复扫描 Running 租约过期、未确认 intent、长时间 Queued、proxy revision 差异。先停用该环境新写任务，检查前执行器是否已终止和宿主机是否仍进行操作，读取实际容器/镜像/健康/卷、迁移结果、代理配置与历史 step。 
- 证实未开始副作用且旧子进程已停止：将旧任务以经核实失败或取消结束，允许新任务重试。
- 证实目标制品和所需服务健康均达标：待核对转成功，补齐 release/audit；若迁移或数据副作用不明则不能仅凭容器健康判成功。
- 证实失败且没有进行中的写操作：核实影响范围后标记失败，管理员决定新任务。
- 状态/操作无法证实：继续 ReconciliationRequired，人工核对、记录依据后才能解除环境锁；不能提供随意“标记成功”的按钮。
 
部署外部副作用不承诺 exactly once。旧 worker 的数据库更新被 epoch 阻止，宿主操作竞争则靠禁止接管未证实停止的执行实例及单 worker 运行约束解决；故障注入是 M0 硬门槛。避免队列 auto retry 导致重复部署；队列只重送未消费工作或唤醒 reconciliation。应有恢复手册列出判断证据和负责角色，不猜测 PID 或容器名即安全。

## 6. 回滚、日志和容量

回滚选择已验证历史 release，并预检所有 artifact/config/secret versions、数据模式兼容性、实际卷和资源，明确风险；启动新 ROLLBACK job 使用同一执行/验证链路，不重新从移动分支构建、不切换数据库镜像/覆盖卷、不自动降级 schema。历史制品缺失、兼容性无法确定或凭证被撤销即拒绝，提供恢复方向。任务成功及观察到的当前 release 分别保存，last successful 只做历史参照。

部署日志 stdout/stderr/系统事件按 jobId、单调 seq、step、stream、timestamp 分批写入；限制单条、缓冲、总量和保存期，超限发截断事件，保留关键错误摘要。元数据、状态、日志 seq 持久化后再由 SSE 发出，事件断开可用 REST 补读。脱敏、去控制字符、避免错误转储环境变量；服务运行日志另通过归属校验和有界 Docker 查询。任务与日志不可用时显示明确错误，不伪造成功。观测状态单独采集；耗时、错误率、队列积压、心跳、磁盘和日志增长为最低运维指标。候选并发/限额依真实主机实测后调整。

## 7. 验证重点

T-06/07/08/09/10/11/17/19：同 key 与不同 key 并发请求；branch 更新仍部署固定 SHA；取码失败、构建失败保持旧版本；中止队列与构建；在 intent 前后、Docker 变更后 DB commit 前分别 kill Worker 并重启，观察实际副作用与 CAS；断线 SSE 补读；历史制品丢失、数据迁移不兼容阻止回滚；磁盘不足和数据库故障禁止新写任务。所有故障注入仅隔离 Linux 测试主机，不在真实业务上测试。

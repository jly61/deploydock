# DeployDock API 契约（评审基线）

版本 0.3 · 设计评审通过（HTTP 方法与参数位置已确认；具体实现待验证） · REST + SSE · [PRD](../product/prd.md) · [数据模型](./data-model.md) · [执行引擎](./deployment-engine.md)

## 1. 通用约定

管理端同源 /api/v1，JSON（UTF-8），UTC ISO-8601 时间、UUID 字符串。部署 UI 使用共享 DTO/OpenAPI 生成类型；NestJS 全局 DTO 验证（未知字段拒绝）、鉴权 guard、异常 filter、request ID、响应映射与日志 interceptor。不得直接将 ORM 实体/异常/秘密返回浏览器。接口变更记录兼容性，先维护契约后实现。物理字段与 OpenAPI 将在 M1 按最小垂直切片落地。

- 成功 GET/PATCH 200，创建普通资源 201，异步变更 202（Location 指向 job）；204 无响应体仅用于明确无内容动作。错误结构参考 problem details（type/title/status/code/detail/requestId/fieldErrors），不泄露堆栈、命令、凭证。
- 401 未认证/过期、403 无权/CSRF、404 不存在或不允许枚举、409 状态/版本/域名/幂等冲突、422 无效配置或不支持、429 请求频率/容量限制（可 retry-after）、503 平台依赖不可用不能受理。Docker 不可用在预检中返回明确失败项；查询历史仍可用时不假装运行健康。
- 列表 cursor/limit（候选默认 20、最大 100）；按确定性排序，nextCursor 可空；日志另按 seq 分页。值可能未知时返回 null 和 reason/observedAt，不返回 0 或健康。约束请求体、上传大小、分页及 SSE 连接数；不得提供任意 URL、shell、Docker filter 给前端。
- 生产 session cookie HttpOnly/Secure、适当 SameSite；服务端持久化会话/撤销；同源写请求验证 CSRF token 与 Origin；登录/初始化限速。SSE 使用同源 session cookie，不在 URL 传 access token，服务端验证权限并定期复核会话/结束过期流。反代不缓存管理响应。
- 写任务端点带 Idempotency-Key（独立用户动作生成）；返回同 job 或 409。配置更新带 expectedVersion 或 If-Match；冲突提示重新加载。GET 无副作用；检查、修改和部署是独立行为。

### 1.1 HTTP 方法与参数设计（2026-12-20 评审确认）

采用 **RESTful 为主、复杂业务按动作设计**，不统一为 POST，也不为形式强行套用资源模型。常规方法约定：

| 方法 | 用途 | 示例 |
| --- | --- | --- |
| GET | 单资源、列表、状态、日志/SSE；不改变业务状态 | GET /projects/:id |
| POST | 创建资源、部署/回滚/取消等动作；复杂查询在确需时例外使用 | POST /projects/:id/deployments |
| PUT | 替换完整资源（含明确的秘密保留语义），重复同一请求不得静默创建额外版本 | PUT /projects/:id/config |
| PATCH | 局部更新 | PATCH /projects/:id |
| DELETE | 明确移除/撤销资源；业务数据删除受独立权限与生命周期约束 | DELETE /source/connections/:id |

复杂筛选（嵌套条件、多值集合、过长或不宜放在 URL 的条件）可以在契约记录理由后使用 POST /资源/search；必须是只读业务语义、有界分页且执行同等鉴权、输入校验及安全检查，不能借查询动作产生任务。普通筛选继续 GET；统一采用现有 cursor/limit 分页，不因 POST 搜索重复引入另一套分页语义。复杂查询接口按实际需要增加，不提前扩展 V1。

| 参数位置 | 规则 | 示例 |
| --- | --- | --- |
| Path | 定位当前资源、明确父资源 | GET /projects/:id |
| Query | 列表筛选、游标、限量、排序 | GET /jobs?projectId=123&state=Failed |
| Body | 创建/变更内容、关联资源 ID、批量 ID、复杂筛选 | POST /projects/:id/rollbacks，body 包含 releaseId |

不重复传递路径中已有的资源 ID；DTO 拒绝多余/矛盾的主键字段。路径通常保持两至三级资源关系内。路径、query、body 所有 ID 都进行类型、存在性、归属/授权和状态检查，不能因 ID 隐藏在 Body 就省略资源级授权；关联 ID 必须属于正确项目/环境。密码、Token、秘密值不放 URL；请求日志不记录明文秘密。所有有副作用的任务 POST 必须遵循既有幂等及并发约束，PUT/PATCH 通过版本控制避免重复创建配置版本。原生 SSE 流保持 GET，断线续读语义不变。

以上为工程接口设计约束；没有新建业务接口或改变现有里程碑范围。具体 OpenAPI 与测试仍随 M1 实现落地。

## 2. 接口目录（按里程碑）

| 方法与路径（前缀 /api/v1） | 职责 | 需求 / 里程碑 |
| --- | --- | --- |
| GET /setup/status; POST /setup | 初始化状态/仅一次安装凭证建账户，受限本机 | F-01 M1 |
| POST /auth/login; POST /auth/logout; GET /auth/session | 登录、撤销、会话与 CSRF 信息 | F-01 M1 |
| GET /source/connections; POST /source/connections; DELETE /source/connections/:id | 管理公开/私有授权引用、撤销（不影响运行资源）；GitHub 安装流程待验证 | F-02 M1 |
| GET /source/connections/:id/branches; POST /source/connections/:id/check | 列举限量分支、校验访问 | F-02 M1 |
| GET /projects; POST /projects; GET /projects/:id; PATCH /projects/:id | 项目列表、创建、详情、有限元数据修改 | F-02 M1 |
| GET /projects/:id/config; PUT /projects/:id/config | 读取脱敏配置、保存新不可变版本；写入秘密替换/保留操作语义 | F-02 M1 |
| GET /projects/:id/config-versions | 历史配置摘要（不返明文秘密） | F-02/08 M1/M2 |
| GET /target; POST /target/check | 当前目标、检测状态/原因/容量；仅一目标 | F-03 M1 |
| POST /projects/:id/preflights; GET /preflights/:id | 检查并解析固定 commit/配置；必要时异步检查、返回可操作结果 | F-03/04/05 M1 |
| POST /projects/:id/deployments | 确认预检快照并受理 DEPLOY | F-04/05 M1 |
| GET /jobs; GET /jobs/:id; GET /jobs/:id/steps | 任务查询、步骤、实际影响及取消条件 | F-05 M1 |
| POST /jobs/:id/cancel; POST /jobs/:id/retry | 请求安全取消、新建相同输入重试 | F-05 M1 |
| GET /jobs/:id/events; GET /jobs/:id/stream | 持久化事件分页、实时 SSE/断线续读 | F-05 M1 |
| GET /projects/:id/services; GET /projects/:id/services/:serviceKey/logs | 实际服务、限定时间/行数日志 | F-06 M1/M2 |
| POST /projects/:id/runtime-actions/preview; POST /projects/:id/runtime-actions | 启停/重启的预览与确认 job | F-06 M2 |
| GET /target/metrics; GET /projects/:id/metrics | 真实采集点及新鲜度，有界范围 | F-06 M2 |
| GET /projects/:id/releases; GET /projects/:id/releases/:releaseId | 已验证制品、观察/期望版本及历史 | F-08 M1/M2 |
| POST /projects/:id/rollback-preflights; POST /projects/:id/rollbacks | 校验制品/配置/数据兼容，确认新 ROLLBACK job | F-08 M2 |
| GET /projects/:id/routes; POST /projects/:id/route-preflights; POST /projects/:id/route-actions | 域名校验/DNS/证书/代理 revision，变更/移除走 job | F-07 M3 |
| GET /projects/:id/backups; POST /projects/:id/backups; POST /backups/:id/restore-preflights; POST /backups/:id/restores | 支持数据库备份与隔离恢复；不提供原地覆盖 | F-09 M3 |
| GET /system/backups; POST /system/backups | 平台元数据/必要配置备份；平台损毁恢复由独立 CLI 手册 | F-09 M3 |
| GET /ops/events; GET /audit; GET /dashboard | 事件历史、审计/工作台状态，观测新鲜度 | F-06/10 M1/M2 |
| GET /settings/notifications; PUT /settings/notifications; POST /settings/notifications/test | 一种外部通知配置（凭证掩码）与验证 | F-10 M3 |
| POST /projects/:id/archive; POST /projects/:id/unarchive; GET /projects/:id/removal-preview | 生命周期/删除影响预览；默认归档不删除数据 | F-12 M1/M2 |
| PUT /projects/:id/auto-deploy; POST /webhooks/github | 显式开启，验签、授权、分支及 delivery 去重再任务受理 | F-11 P1 |

项目默认唯一环境；API 解析后在服务端绑定 environment/target，不能接受任意跨项目外键。非公开 webhook 使用原始请求体验签和及时响应，无管理员 session；P1 前不暴露。运维动作、域名删除等并发防护和异步机制统一。真正永久数据删除不属于常规 V1 接口。

## 3. 典型部署交互（字段示例）

1. 保存配置请求包含 expectedVersion，composePath、branch、entryService、entryPort、healthSpec 与普通变量，以及秘密值 retain/set/remove 显式操作。服务端生成 configVersionId。秘密不可通过 GET 读回；不接受客户端以掩码字符串代替原始值。
2. POST /projects/:id/preflights 传 configVersionId 与 ref；同步小检查或 202 + preflightId 后轮询。Ready 结果示例，ID/哈希均示意：

```json
{
  "id": "preflight_example",
  "state": "Ready",
  "commitSha": "0123456789abcdef0123456789abcdef01234567",
  "configVersionId": "config_example",
  "expiresAt": "2026-12-20T10:15:00Z",
  "checks": [
    {"code": "SOURCE_ACCESS", "result": "Passed"},
    {"code": "CAPACITY", "result": "Passed"}
  ],
  "warnings": [],
  "executionChecksPending": ["COMPOSE_EFFECTIVE_MODEL", "RESOURCE_OWNERSHIP"],
  "canConfirm": true
}
```

预检有界，不必在 HTTP 请求内完成构建或规范化全部 Compose 模型；执行器必须完整重检，预检 UI 明确哪些检查已通过、哪些尚待执行。绑定 actor/project/environment/config/commit/policyVersion，过期或关键策略变化需重检。确认之前分支变化仍按该 SHA；可主动刷新预检获新版本。用户确认不等于放弃执行安全检查。

3. POST /projects/:id/deployments，header Idempotency-Key，body 包含 preflightId 与 expectedConfigVersionId；拒绝客户端自由指定命令或部署目标。相同 key 相同请求重复返回同一个 job。

```json
{
  "jobId": "job_example",
  "state": "Queued",
  "statusUrl": "/api/v1/jobs/job_example",
  "streamUrl": "/api/v1/jobs/job_example/stream"
}
```

202 是已持久化受理，非部署成功。GET job 返回 state、step、timestamps、commitSha、configVersionId、trigger、canCancel、canRetry、errorCode/errorSummary、impactState、observedRelease、desiredRelease、lastSeq。用户可以离开后重开任务页。

409 示例：

```json
{
  "type": "about:blank",
  "title": "当前项目已有变更任务",
  "status": 409,
  "code": "ACTIVE_JOB_EXISTS",
  "detail": "请等待当前任务完成或核对结果。",
  "activeJobId": "job_existing",
  "requestId": "req_example"
}
```

错误码候选 SOURCE_FORBIDDEN、COMPOSE_UNSUPPORTED、PREFLIGHT_EXPIRED、CONFIG_VERSION_CONFLICT、ACTIVE_JOB_EXISTS、IDEMPOTENCY_KEY_CONFLICT、DOCKER_UNAVAILABLE、CAPACITY_INSUFFICIENT、BUILD_FAILED、HEALTH_FAILED、RECONCILIATION_REQUIRED、ARTIFACT_UNAVAILABLE、MIGRATION_INCOMPATIBLE、DOMAIN_CONFLICT、BACKUP_INVALID、SECRET_UNAVAILABLE；UI 按稳定 code 展示可操作信息，detail 不作为判断逻辑。

## 4. 日志实时契约

GET /jobs/:id/events?after=120&limit=200 读取 seq 大于游标的持久化事件；向前查看用 before（互斥）；返回 items、oldestAvailableSeq、latestSeq、hasMore、truncated。每条 event 带 seq、type、timestamp、stepKey、stream、脱敏 payload。SSE GET /jobs/:id/stream?after=120，接受 Last-Event-ID；重连优先有效 Last-Event-ID，回放后持续订阅持久化追加，防止回放/订阅竞态漏事件。每条已落库 event 带 id: seq，event: log/state/step/system，data JSON；心跳为无 seq 注释或控制消息，不推进业务游标。

```text
id: 121
event: step
data: {"seq":121,"stepKey":"BUILD_PULL","state":"Running"}

id: 122
event: log
data: {"seq":122,"stepKey":"BUILD_PULL","stream":"stdout","text":"Building application image"}
```

客户端按 seq 去重，不依赖 SSE 顺序猜业务结果；存在 retention gap 时发送明确 gap 控制事件并重新获取最新任务摘要（历史缺失不假装完整），后续补读。保持有限内存/每连接流量，慢消费者断开后续读，终态读取至 latestSeq 后关闭；SSE 代理保持流式，不缓存或缓冲，部署故障时轮询 REST 降级。日志客户端纯文本转义、滚动与虚拟化，支持固定位置查看以及自动跟随的显式开关。NestJS SSE 技术参考 https://docs.nestjs.com/techniques/server-sent-events （最终使用版本核验）。
 
## 5. 契约测试

鉴权、CSRF、输入/错误码、并发/CAS、idempotency、SSE 断线/重连/过期/保留缺口、日志脱敏、跨对象访问、DTO 类型生成一致性；测试基于真实 Nest/PG，而非纯前端 mock。正式 OpenAPI 每个里程碑补齐完整 request/response schema、示例和接口测试，当前为契约设计不是已部署接口。

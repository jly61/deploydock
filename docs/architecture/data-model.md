# DeployDock 数据模型与持久化设计

版本 0.2 · 逻辑设计，物理 schema 与迁移待 M0 验证 · [PRD](../product/prd.md) · [任务引擎](./deployment-engine.md)

## 1. 设计原则

平台 PostgreSQL 持久化业务真相，受管应用数据库独立。以 UUID/稳定标识为主键，UTC timestamptz；列表按 created_at + id 游标分页。数据关系、约束用关系模型；输入快照/能力结构/错误详情等有限 JSONB，不用一张万能 JSON 表。配置与发布版本不可变，状态变更保留事件与审计。数据访问候选 Prisma；复杂约束及锁用经 review 的参数化 SQL 迁移/查询，不依靠前端校验。以下字段是逻辑接口而非最终 SQL，M0 物理模型根据 PoC 修订。先实现 M1 需要的表和约束，其它在对应迭代迁移，不一次性造全套平台。

```mermaid
erDiagram
    TARGET ||--o{ ENVIRONMENT : manages
    PROJECT ||--o{ ENVIRONMENT : includes
    REPO_CONNECTION ||--o{ PROJECT : authorizes
    ENVIRONMENT ||--o{ CONFIG_VERSION : config
    CONFIG_VERSION ||--o{ JOB : snapshot
    ENVIRONMENT ||--o{ JOB : executes
    JOB ||--o{ JOB_STEP : records
    JOB ||--o{ JOB_EVENT : streams
    JOB ||--o{ OUTBOX : dispatches
    ENVIRONMENT ||--o{ RELEASE : history
    RELEASE ||--o{ RELEASE_ARTIFACT : contains
    ENVIRONMENT ||--o{ MANAGED_RESOURCE : owns
    ENVIRONMENT ||--o{ ROUTE : binds
    ENVIRONMENT ||--o{ BACKUP : protects
    SECRET ||--o{ SECRET_VERSION : versions
    CONFIG_VERSION ||--o{ CONFIG_SECRET_REF : references
    SECRET_VERSION ||--o{ CONFIG_SECRET_REF : used_by
```

## 2. 实体与字段

| 表 / 里程碑 | 核心字段（除 id、时间戳） | 规则 |
| --- | --- | --- |
| admins / M1 | username_normalized, password_hash, status | 初始化唯一管理员；未来角色另议 |
| sessions / M1 | admin_id, token_hash, expires_at, revoked_at | 不存可直接使用的明文 session token |
| repo_connections / M1 | provider, repo_numeric_id, owner/name snapshot, access_mode, installation_id, credential_ref, status, checked_at | 公有或显式授权；存稳定仓库标识，改名不误授权 |
| targets / M1 | instance_key, runtime_type, capabilities, last_seen_at, observed_state | 本实例仅一个活跃目标；不预先实现远程代理 |
| projects / M1 | slug, display_name, repo_connection_id, archived_at | 稳定 slug 与显示名称分开；保留历史 |
| environments / M1 | project_id, target_id, compose_key, name, current_config_id, desired_release_id, observed_release_id, observed_at, desired_runtime_state | M1 单环境唯一 project_id；后续迁移放开，不预先造组织系统 |
| config_versions / M1 | environment_id, version_no, repository_id/ref/compose_path, entry_service/port, health_spec, non_secret_config, policy_version, created_by | 版本不可变；CAS 按当前版本创建新版本；保存不触发发布 |
| secrets / secret_versions / config_secret_refs / M1 | secret scope/name；version, sealed_value, nonce, key_version, revoked_at；config_id/service/env_key/secret_version_id | 独立密文，配置仅引用版本；被任务或历史版本引用禁止随便删除；轮换生成新版本 |
| preflights / M1 | actor_id, environment_id, commit_sha, config_version_id, findings, expires_at, policy_version | 限时且绑定用户/环境，确认时校验；无明文秘密；初步结果执行前复查 |
| jobs / M1 | environment_id, target_id, kind, trigger, input_snapshot, config_version_id, commit_sha, requested_by, retry_of_id, rollback_release_id, state, state_version, epoch, owner, lease_until, heartbeat_at, cancel_requested_at, error_code, started/finished_at, impact_state | 详见状态机；输入固定；终态不可重新运行；待核对仍占互斥锁 |
| idempotency_keys / M1 | actor_id, operation, key, request_hash, job_id, result_status | actor/operation/key 唯一；过期政策须防旧请求重复切换 |
| job_outbox / M1 | job_id, event_type, payload_version, attempts, next_attempt_at, sent_at, last_error_code | 与 job 同事务；队列是调度，不是业务真相 |
| job_steps / M1 | job_id, step_key, order_no, attempt_no, state, intent, observed_result, started/finished_at, error_code | 关键副作用 intent 先落库；记录 epoch；错误脱敏 |
| job_events / M1 | job_id, seq, timestamp, type, step_key, stream, text_chunk, metadata | (job_id,seq) 唯一；日志和状态事件统一续读；记录截断/保留缺口 |
| releases / M1/M2 | environment_id, job_id, commit_sha, config_version_id, manifest_ref/checksum, compatibility_note, health_verified_at, artifact_state | 已验证历史不可覆盖；失败切换由 jobs/observations 记录，不假装成功 |
| release_artifacts / M1/M2 | release_id, service_key, image_id, digest, local_tag, retained_at, status | 每服务固定制品；缺失不可回滚；数据库/有状态依赖版本变化显式校验 |
| managed_resources / M1 | environment_id, kind, logical_key, docker_id, observed_labels, created_job_id, last_observed_at, state | 精确核对归属及资源类型；同一环境 logical key 稳定，换容器后保留替换事件 |
| runtime_observations / M1/M2 | environment_id, resource_id, observed_at, state, health, metrics, source, error | 真实采集、按策略保留；未知/过期不是零 |
| routes / M3 | environment_id, host_normalized, service_key, port, desired_revision, applied_revision, dns_state, tls_state, last_checked_at | 全局唯一 host；保留管理域名；全局代理配置单独 revision/hash 记录 |
| backups / M3 | environment_id 或平台作用域, source_type, source_identity, artifact_ref, checksum, byte_size, verification_state, status, completed_at | 应用与平台不同来源；备份密文位置只脱敏显示；恢复新 job，不默认覆盖 |
| ops_events / M2/M3 | scope, resource_id, type, severity, dedupe_key, first_seen_at, last_seen_at, resolved_at, details | 活动事件去重与恢复；通知尝试另记录结果 |
| audit_records / M1～M3 | actor_id/type, action, resource_type/id, request_id/job_id, outcome, summary, time | 追加记录；不得含秘密或完整用户输入 |
| webhook_deliveries / P1 | provider_delivery_id, installation/repo_id, ref, commit_sha, result, job_id | 验签后唯一 delivery；脱敏摘要；branch policy；不提前实现 |

platform proxy revision、初始化标记、schema/version 等少量系统配置使用受约束 singleton/system_state；备份、实时观测等表到里程碑再细化。依赖表有外键与 scope 约束；不能仅客户端传入环境 uuid 就读取其他项目/凭证。项目归档用软归档；物理删除 FK RESTRICT 默认拒绝存在运行资源、数据卷、历史引用或备份的删除，运维释放通过专用操作。

## 3. 关键约束和事务

- targets 活动唯一；environments project_id 唯一（V1）；compose_key 在 target 范围内唯一；config version_no 在 environment 唯一。
- jobs 对环境内会改变运行/恢复状态的任务统一互斥。建议真实 SQL partial unique index，所有这些 kind 都处于锁范围，不依赖应用层查完再插入造成竞态。
 
```sql
-- 示例逻辑，不是已执行迁移。枚举命名以最终 schema 为准。
CREATE UNIQUE INDEX jobs_one_active_per_environment
  ON jobs (environment_id)
  WHERE state IN ('Queued', 'Running', 'ReconciliationRequired');
```

平台级任务（如平台备份）使用独立明确 scope/锁，不借 nullable environment_id 绕过并发规则。代理 revision 全局写串行。idempotency_keys 唯一约束与请求哈希，job/outbox/audit 原子提交；失败整体回滚。并发插入遇 unique violation 返回已存在 job/冲突。 
- claim UPDATE WHERE state='Queued' AND version=expected；写回需 epoch、状态、版本匹配；lease 超时进入对账，不能仅通过 DB 解除主机不确定性。进度/seq 写入与业务状态变更一致；每 job seq 在事务内安全分配，不能用客户端本地时间做游标。
- 发布记录 + 观察证据 + job 结果尽可能同事务；外部 Docker action 不在 DB transaction 内。外部动作成功而 DB 失败按待核对恢复。配置创建锁定 environment/current_config_version，按旧版本 CAS；秘密值版本化，读取 scope 检查。
- route 以小写/规范化后的 hostname 唯一，拒绝保留域名和非法输入（域名规范化策略 M0 验证），成功 applied_revision 与实际代理配置核对。 
- 所有列表对 actor/资源授权并排序稳定，repo 连接、env、config、job、release 的关联必须属于同一 scope。避免循环 FK 更新失败，迁移与事务设计中对 nullable current pointer、删除策略验证。

## 4. 索引、保留和迁移

查询优先：jobs(environment_id,created_at,id)、jobs(state,lease_until)、outbox(sent_at,next_attempt_at)、steps(job_id,order_no,attempt_no)、events(job_id,seq)、releases(environment_id,created_at,id)、observations(resource_id,observed_at)、audit(time,id)、ops_events(dedupe_key) 活动唯一索引（resolved_at IS NULL），routes(host_normalized)；以实际 EXPLAIN 与压测决定次要索引。大日志分批写、限长、TTL/容量保留；历史摘要/审计候选 >=30 天（容量评估），清理事件需要保留 oldestAvailableSeq 和 gap 信息；不可删除仍在运行或被可回滚版本引用的制品。指标保留周期/聚合粒度在 M2 测量后定，不自建通用时序库。
 
数据库迁移由明确发布步骤和独立迁移角色执行，CI 对空库+上一版本快照升级做测试；生产前备份且评估向前兼容、锁表与恢复时间，禁止自动 reset。平台运行账号无 DDL/超级用户权限；队列库单独 schema/必要权限，经验证后确定。API 和 Worker DB roles 按任务分工最小化，不允许受管应用连接平台数据库。备份与恢复时一起匹配 schema version、密钥和受管资源元数据；恢复后必须结合 Docker 实际状态重新核对。生产启用空间监测、连接池上限与慢查询诊断；不以本地样本推断云端性能。

## 5. 验收

T-02/03/04/08/09/10/11/16/17/18/19/21 对应约束。用真实 PostgreSQL 集成测试，不以 SQLite 代替 partial unique index、事务并发和恢复验证。测试配置不可变、跨项目 FK/scope、不同 key 并发冲突、事务失败不产生孤儿 job/outbox、旧 epoch 无法写状态、SSE seq 续读和 retention、应用数据卷与平台数据边界、恢复后的资源核对。物理迁移脚本在 M0/M1 评审后创建。

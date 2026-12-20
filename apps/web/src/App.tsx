import { Button, ConfigProvider, Tag, theme } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { fetchHealth } from './health';
import { useTheme } from './theme';

function HealthRow({
  endpoint,
  title,
  description,
}: {
  endpoint: 'live' | 'ready';
  title: string;
  description: string;
}) {
  const query = useQuery({
    queryKey: ['health', endpoint],
    queryFn: () => fetchHealth(endpoint),
    retry: false,
    refetchInterval: 5000,
  });
  const status = query.isPending
    ? 'loading'
    : query.isError
      ? 'unknown'
      : query.data;
  const label = {
    loading: '检查中',
    healthy: '健康',
    unhealthy: '不健康',
    unknown: '未知',
  }[status];
  const color =
    status === 'healthy'
      ? 'success'
      : status === 'unhealthy'
        ? 'error'
        : 'default';
  return (
    <section className="health-row" aria-label={title}>
      <div>
        <h3>{title}</h3>
        <p>{description}</p>
        <code>GET /health/{endpoint}</code>
      </div>
      <div className="health-result" aria-live="polite">
        <Tag color={color}>{label}</Tag>
        <p>
          {query.isError
            ? '无法连接，请检查 API 是否启动。'
            : status === 'unhealthy'
              ? '请检查开发 PostgreSQL 是否可用。'
              : status === 'unknown'
                ? '响应无法确认健康状态，请检查 API。'
                : query.dataUpdatedAt
                  ? `检查于 ${new Date(query.dataUpdatedAt).toLocaleTimeString()}`
                  : '正在获取真实状态…'}
        </p>
        <Button
          size="small"
          loading={query.isFetching}
          onClick={() => {
            void query.refetch();
          }}
        >
          重新检查
        </Button>
      </div>
    </section>
  );
}

export function App() {
  const { mode, resolved, setMode } = useTheme();
  return (
    <ConfigProvider
      theme={{
        algorithm:
          resolved === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: resolved === 'dark' ? '#6997F8' : '#1D5BD7',
          colorSuccess: resolved === 'dark' ? '#57D49B' : '#167347',
          colorError: resolved === 'dark' ? '#FF9B95' : '#B42318',
          borderRadius: 8,
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        },
      }}
    >
      <div className="shell">
        <header>
          <a className="brand" href="/">
            DeployDock
          </a>
          <label className="theme-control">
            外观
            <select
              aria-label="外观"
              value={mode}
              onChange={(event) => {
                const value = event.target.value;
                if (value === 'light' || value === 'dark' || value === 'system')
                  setMode(value);
              }}
            >
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </label>
        </header>
        <main>
          <div className="intro">
            <Tag>M0 · 工程初始化</Tag>
            <h1>工程状态</h1>
            <p>检查本地 API 与数据库连接，确认开发环境已准备就绪。</p>
          </div>
          <article className="health-panel">
            <div className="panel-heading">
              <h2>服务健康</h2>
              <span>每 5 秒自动检查</span>
            </div>
            <HealthRow
              endpoint="live"
              title="API 存活"
              description="确认 API 进程能响应请求。"
            />
            <HealthRow
              endpoint="ready"
              title="数据库就绪"
              description="由 API 实际检查 PostgreSQL 连接。"
            />
          </article>
          <aside>
            <h2>当前工程范围</h2>
            <p>
              Web、API 与 Worker 可独立启动。Worker
              仅检查数据库连接，其状态请查看独立进程日志。
            </p>
            <p>本阶段尚未实现登录、项目管理与部署功能。</p>
          </aside>
        </main>
        <footer>DeployDock · 本地开发环境</footer>
      </div>
    </ConfigProvider>
  );
}

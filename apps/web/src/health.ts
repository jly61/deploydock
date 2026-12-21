export type HealthStatus = 'healthy' | 'unhealthy' | 'unknown';

export async function fetchHealth(
  endpoint: 'live' | 'ready',
): Promise<HealthStatus> {
  const response = await fetch(`/health/${endpoint}`, {
    signal: AbortSignal.timeout(4000),
    cache: 'no-store',
  });
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null || !('status' in body))
    return 'unknown';
  if (response.status === 200 && body.status === 'ok') return 'healthy';
  if (
    response.status === 503 &&
    body.status === 'error' &&
    'code' in body &&
    body.code === 'DEPENDENCY_UNAVAILABLE'
  )
    return 'unhealthy';
  return 'unknown';
}

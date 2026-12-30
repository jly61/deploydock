import { createHash } from 'node:crypto';
export function check(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const hash = (value: unknown) =>
  createHash('sha256').update(canonical(value)).digest('hex');
export function domain(value: string) {
  const host = value.toLowerCase().replace(/\.$/, '');
  check(/^[a-z][a-z0-9-]*\.test$/.test(host), 'DOMAIN_INVALID');
  check(host !== 'manage.test', 'DOMAIN_RESERVED');
  return host;
}
export function config(
  revision: number,
  aVersion: 'a1' | 'a2' = 'a1',
  hosts = ['a.test', 'b.test'],
) {
  const names = hosts.map(domain);
  check(names.length === 2 && new Set(names).size === 2, 'DOMAIN_CONFLICT');
  check(names[0] === 'a.test' && names[1] === 'b.test', 'DOMAIN_NOT_APPROVED');
  check(
    Number.isSafeInteger(revision) &&
      revision >= 0 &&
      ['a1', 'a2'].includes(aVersion),
    'REVISION_INVALID',
  );
  const proxy = (dial: string) => ({
    handler: 'reverse_proxy',
    upstreams: [{ dial }],
    flush_interval: -1,
  });
  return {
    admin: { listen: 'unix//admin/caddy.sock|0660' },
    apps: {
      http: {
        servers: {
          entry: {
            listen: [':8080'],
            automatic_https: { disable: true },
            routes: [
              {
                '@id': `revision-${revision}`,
                match: [{ host: ['a.test'] }],
                handle: [
                  { handler: 'rewrite', uri: `/${aVersion}` },
                  proxy('app-a:8080'),
                ],
                terminal: true,
              },
              {
                match: [{ host: ['b.test'] }],
                handle: [proxy('app-b:8080')],
                terminal: true,
              },
              {
                match: [{ host: ['manage.test'] }],
                handle: [proxy('stream:8080')],
                terminal: true,
              },
              {
                handle: [
                  {
                    handler: 'static_response',
                    status_code: 421,
                    body: 'UNKNOWN_HOST',
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };
}
export function cursor(header: string | undefined, query: string | null) {
  const value = header ?? query ?? '0';
  check(/^(0|[1-9][0-9]{0,9})$/.test(value), 'CURSOR_INVALID');
  return Number(value);
}
export function redact(text: string) {
  const clean = [
    ...text.replace(/(?:token|password|secret)=[^\s]+/gi, '[REDACTED]'),
  ]
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)
      );
    })
    .join('');
  return Buffer.from(clean)
    .subarray(0, 4096)
    .toString('utf8')
    .replace(/\ufffd$/, '');
}
export function summary(values: number[]) {
  check(values.length > 0, 'EMPTY_METRIC');
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return {
    samples: values.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted.at(-1),
  };
}

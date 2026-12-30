import { expect, it } from 'vitest';
import {
  canonical,
  config,
  cursor,
  domain,
  hash,
  redact,
  summary,
} from './model.js';
it('normalizes approved domains and rejects conflicts/reserved/URLs', () => {
  expect(domain('A.TEST.')).toBe('a.test');
  for (const value of [
    'manage.test',
    'MANAGE.TEST.',
    'https://a.test',
    'a.test:80',
    '*.test',
    'a.test/',
  ])
    expect(() => domain(value)).toThrow();
  expect(() => config(1, 'a1', ['a.test', 'A.TEST.'])).toThrow(
    'DOMAIN_CONFLICT',
  );
  expect(() => config(1, 'a1', ['c.test', 'b.test'])).toThrow(
    'DOMAIN_NOT_APPROVED',
  );
});
it('canonical digest ignores JSON key ordering but includes all route changes', () => {
  expect(hash({ b: 2, a: 1 })).toBe(hash({ a: 1, b: 2 }));
  expect(hash(config(0))).not.toBe(hash(config(1)));
  expect(hash(config(1))).not.toBe(hash(config(1, 'a2')));
  expect(canonical([2, 1])).not.toBe(canonical([1, 2]));
});
it('Last-Event-ID takes precedence and invalid values cannot fall back', () => {
  expect(cursor('10', '2')).toBe(10);
  expect(cursor(undefined, '2')).toBe(2);
  for (const value of ['x:1', '-1', '1.5', '01', '', '99999999999'])
    expect(() => cursor(value, '0')).toThrow('CURSOR_INVALID');
});
it('redacts secrets and control characters before bounded persistence', () => {
  expect(redact('password=abc token=def\u0000')).toBe('[REDACTED] [REDACTED]');
  expect(redact('x'.repeat(5000))).toHaveLength(4096);
  expect(Buffer.byteLength(redact('测'.repeat(3000)))).toBeLessThanOrEqual(
    4096,
  );
});
it('computes measured nearest-rank percentiles without synthetic samples', () => {
  expect(summary([4, 1, 3, 2])).toEqual({
    samples: 4,
    p50: 2,
    p95: 4,
    p99: 4,
    max: 4,
  });
  expect(() => summary([])).toThrow('EMPTY_METRIC');
});

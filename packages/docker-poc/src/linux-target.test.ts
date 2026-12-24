import { expect, it } from 'vitest';
import { linuxRunId } from './linux-target.js';
it('requires explicit canonical VM workdir and Linux', () => {
  const root = '/home/ubuntu/deploydock-m0-02/run-0123456789abcdef/work';
  expect(linuxRunId(root, 'linux')).toBe('0123456789abcdef');
  for (const value of [
    root + '/..',
    root.replace('/work', '/other'),
    '/tmp/work',
    '',
    root + ';true',
  ])
    expect(() => linuxRunId(value, 'linux')).toThrow('LINUX_TARGET_PATH');
  expect(() => linuxRunId(root, 'darwin')).toThrow('LINUX_TARGET_PATH');
});

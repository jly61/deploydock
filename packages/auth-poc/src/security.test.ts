import { describe, expect, it } from 'vitest';
import {
  cookie,
  digest,
  passwordHash,
  passwordMatches,
  sessionCookie,
  writeAllowed,
} from './security.js';
import { MockInstallation } from './mock-app.js';
import { cleanEnv } from './git.js';
import { assertNoSecrets, variants } from './source-experiment.js';

describe('identity policies', () => {
  it('uses salted Argon2id and verifies only the right password', async () => {
    const password = 'test-only-long-password';
    const a = await passwordHash(password);
    const b = await passwordHash(password);
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(a).not.toBe(b);
    expect(await passwordMatches(a, password)).toBe(true);
    expect(await passwordMatches(a, 'wrong-password')).toBe(false);
    await expect(passwordHash('short')).rejects.toThrow('PASSWORD_POLICY');
  });
  it('enforces exact Origin and CSRF together', () => {
    const token = 'synthetic-csrf';
    const hash = digest(token);
    const origin = 'http://127.0.0.1:1234';
    expect(writeAllowed(origin, origin, token, hash)).toBe(true);
    for (const other of [undefined, 'null', `${origin}.evil`, 'http://evil'])
      expect(writeAllowed(other, origin, token, hash)).toBe(false);
    for (const other of [undefined, '', 'wrong'])
      expect(writeAllowed(origin, origin, other, hash)).toBe(false);
  });
  it('rejects duplicate cookies and emits production attributes', () => {
    expect(sessionCookie('dd_session=a; dd_session=b')).toBe('');
    expect(sessionCookie('other=x; dd_session=a')).toBe('a');
    expect(cookie('a', true)).toBe(
      'dd_session=a; Path=/; HttpOnly; SameSite=Strict; Secure',
    );
    expect(cookie('', true, true)).toContain('Max-Age=0');
  });
  it('does not inherit host credentials or Git configuration', () => {
    const env = cleanEnv('/fixture');
    expect(Object.keys(env).sort()).toEqual(
      [
        'GIT_ALLOW_PROTOCOL',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_TERMINAL_PROMPT',
        'HOME',
        'LANG',
        'PATH',
      ].sort(),
    );
    expect(env['GIT_CONFIG_GLOBAL']).toBe('/dev/null');
  });
  it('detects raw and encoded credential leaks with a positive control', () => {
    const needles = variants(['synthetic-test-secret']);
    for (const needle of needles)
      expect(() =>
        assertNoSecrets(
          Buffer.concat([Buffer.from('prefix'), needle]),
          needles,
        ),
      ).toThrow('SECRET_LEAK');
    expect(() =>
      assertNoSecrets(Buffer.from('sanitized fixture'), needles),
    ).not.toThrow();
  });
});
describe('mock installation only', () => {
  it('denies excess repo and write permission', () => {
    const app = new MockInstallation();
    expect(() =>
      app.issue(['fixture', 'other'], { contents: 'read', metadata: 'read' }),
    ).toThrow('MOCK_SCOPE_DENIED');
    expect(() =>
      app.issue(['fixture'], { contents: 'write', metadata: 'read' }),
    ).toThrow('MOCK_SCOPE_DENIED');
  });
  it('distinguishes token expiry/revoke from installation revoke', () => {
    let now = 0;
    const app = new MockInstallation(() => now);
    const permissions = { contents: 'read', metadata: 'read' };
    const expired = app.issue(['fixture'], permissions);
    now = 1001;
    expect(app.valid(expired)).toBe(false);
    const revoked = app.issue(['fixture'], permissions);
    const other = app.issue(['fixture'], permissions);
    app.revokeToken(revoked);
    expect(app.valid(revoked)).toBe(false);
    expect(app.valid(other)).toBe(true);
    app.revokeInstallation();
    expect(app.valid(other)).toBe(false);
    expect(() => app.issue(['fixture'], permissions)).toThrow(
      'MOCK_SCOPE_DENIED',
    );
  });
});

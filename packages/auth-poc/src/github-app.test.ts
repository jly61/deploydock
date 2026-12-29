import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  appJwt,
  checkPermissions,
  configDirectory,
  InstallationAdapter,
  parseConfig,
  permissions,
  type ApiResult,
  type ApiTransport,
} from './github-app.js';

const authorization = {
  owner: 'fixture-owner',
  repository: 'fixture-repo',
  appSlug: 'fixture-app',
};
const config = {
  appId: 1,
  installationId: 2,
  repositoryId: 3,
  owner: authorization.owner,
  repository: authorization.repository,
  privateKeyPath: `${configDirectory}/private-key.pem`,
};
const repository = {
  id: 3,
  name: 'fixture-repo',
  full_name: 'fixture-owner/fixture-repo',
  private: true,
  owner: { login: 'fixture-owner' },
};
const app = {
  id: 1,
  slug: 'fixture-app',
  owner: { login: 'fixture-owner' },
  permissions,
  installations_count: 1,
};
const installation = {
  id: 2,
  app_id: 1,
  app_slug: 'fixture-app',
  account: { login: 'fixture-owner' },
  repository_selection: 'selected',
  suspended_at: null,
  permissions,
};
const tokenResult = () => ({
  token: 'synthetic-installation-token-only',
  expires_at: new Date(Date.now() + 3600000).toISOString(),
  repositories: [repository],
  permissions,
});
function fixture(overrides: Record<string, ApiResult> = {}) {
  const calls: { method: string; path: string; body: object | undefined }[] =
    [];
  const responses: Record<string, ApiResult> = {
    '/app': { status: 200, body: app, paginated: false },
    '/app/installations/2': {
      status: 200,
      body: installation,
      paginated: false,
    },
    '/app/installations/2/access_tokens': {
      status: 201,
      body: tokenResult(),
      paginated: false,
    },
    '/installation/repositories?per_page=100': {
      status: 200,
      body: { total_count: 1, repositories: [repository] },
      paginated: false,
    },
    '/installation/token': { status: 204, body: null, paginated: false },
    ...overrides,
  };
  const transport: ApiTransport = async (method, path, _credential, body) => {
    calls.push({ method, path, body });
    const result = responses[path];
    if (!result) throw new Error('UNEXPECTED_API');
    return result;
  };
  return {
    adapter: new InstallationAdapter(
      config,
      authorization,
      () => 'synthetic-jwt',
      transport,
    ),
    calls,
  };
}
describe('real App adapter without real credentials in tests', () => {
  it('pins local config to separately authorized identity and key path', () => {
    expect(parseConfig({ ...config, appId: '1' }, authorization)).toEqual(
      config,
    );
    expect(() =>
      parseConfig({ ...config, repository: 'other' }, authorization),
    ).toThrow('CONFIG_IDENTITY_MISMATCH');
    expect(() =>
      parseConfig({ ...config, privateKeyPath: '/tmp/other' }, authorization),
    ).toThrow('KEY_PATH_MISMATCH');
    expect(() =>
      parseConfig(
        { ...config, appId: Number.MAX_SAFE_INTEGER + 1 },
        authorization,
      ),
    ).toThrow('INVALID_ID');
  });
  it('signs interoperable RS256 JWT with backdated iat and bounded expiry', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const jwt = appJwt(privateKey, 1, 1700000000000);
    const [header, payload, signature] = jwt.split('.');
    expect(header && payload && signature).toBeTruthy();
    expect(
      JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()),
    ).toEqual({ iat: 1699999940, exp: 1700000540, iss: '1' });
    expect(
      JSON.parse(Buffer.from(header ?? '', 'base64url').toString()),
    ).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature ?? '', 'base64url'),
      ),
    ).toBe(true);
  });
  it.each([
    { contents: 'write', metadata: 'read' },
    { ...permissions, issues: 'read' },
    { contents: 'read' },
  ])('rejects extra or incomplete permissions %j', (value) => {
    expect(() => checkPermissions(value)).toThrow('PERMISSION_SCOPE_EXCEEDED');
  });
  it('validates identity before issuing a token explicitly scoped to one repo', async () => {
    const { adapter, calls } = fixture();
    await expect(adapter.issue()).rejects.toThrow('IDENTITY_NOT_VERIFIED');
    expect(calls).toHaveLength(0);
    await adapter.verifyIdentity();
    const token = await adapter.issue();
    await adapter.repositoryScope(token.token);
    await adapter.revoke(token.token);
    expect(calls[2]).toEqual({
      method: 'POST',
      path: '/app/installations/2/access_tokens',
      body: { repository_ids: [3], permissions },
    });
    expect(calls.at(-1)?.path).toBe('/installation/token');
  });
  it.each([
    ['/app', { ...app, slug: 'other' }],
    ['/app', { ...app, installations_count: 2 }],
    ['/app', { ...app, permissions: { ...permissions, issues: 'write' } }],
    ['/app/installations/2', { ...installation, repository_selection: 'all' }],
    ['/app/installations/2', { ...installation, account: { login: 'other' } }],
  ] as const)(
    'halts all subsequent access after identity/scope mismatch: %s',
    async (path, body) => {
      const { adapter, calls } = fixture({
        [path]: { status: 200, body, paginated: false },
      });
      await expect(adapter.verifyIdentity()).rejects.toThrow();
      const count = calls.length;
      await expect(adapter.issue()).rejects.toThrow();
      await expect(adapter.revoke('synthetic')).rejects.toThrow(
        'ACCESS_HALTED',
      );
      expect(calls).toHaveLength(count);
    },
  );
  it.each([
    { ...tokenResult(), repositories: [repository, { ...repository, id: 4 }] },
    { ...tokenResult(), repositories: [{ ...repository, id: 4 }] },
    { ...tokenResult(), permissions: { ...permissions, contents: 'write' } },
    {
      ...tokenResult(),
      expires_at: new Date(Date.now() + 7200000).toISOString(),
    },
    { ...tokenResult(), expires_at: new Date(Date.now() - 1000).toISOString() },
  ])('rejects token scope and lifetime violations', async (body) => {
    const { adapter } = fixture({
      '/app/installations/2/access_tokens': {
        status: 201,
        body,
        paginated: false,
      },
    });
    await adapter.verifyIdentity();
    await expect(adapter.issue()).rejects.toThrow();
    expect(adapter.halted).toBe(true);
  });
  it('rejects pagination or extra accessible repositories instead of following them', async () => {
    const { adapter, calls } = fixture({
      '/installation/repositories?per_page=100': {
        status: 200,
        body: { total_count: 2, repositories: [repository] },
        paginated: true,
      },
    });
    await adapter.verifyIdentity();
    const token = await adapter.issue();
    await expect(adapter.repositoryScope(token.token)).rejects.toThrow(
      'REPOSITORY_SCOPE_EXCEEDED',
    );
    expect(calls).toHaveLength(4);
  });
  it('requires real unauthorized status, not a network/server failure, for token denial', async () => {
    for (const status of [200, 403, 404, 500]) {
      const { adapter } = fixture({
        '/installation/repositories?per_page=100': {
          status,
          body: null,
          paginated: false,
        },
      });
      await expect(adapter.confirmDenied('synthetic')).rejects.toThrow(
        'REVOKED_TOKEN_STILL_ACTIVE',
      );
    }
    const { adapter } = fixture({
      '/installation/repositories?per_page=100': {
        status: 401,
        body: null,
        paginated: false,
      },
    });
    expect(await adapter.confirmDenied('synthetic')).toBe(401);
  });
});

describe('removed installation evidence', () => {
  function removed(overrides: Record<string, ApiResult> = {}) {
    return fixture({
      '/app': {
        status: 200,
        body: { ...app, installations_count: 0 },
        paginated: false,
      },
      '/app/installations/2': { status: 404, body: null, paginated: false },
      '/app/installations/2/access_tokens': {
        status: 404,
        body: null,
        paginated: false,
      },
      ...overrides,
    });
  }
  it('requires verified App and original installation 404 before scoped issuance probe', async () => {
    const { adapter, calls } = removed();
    await expect(adapter.probeRemovedToken()).rejects.toThrow(
      'REMOVAL_NOT_VERIFIED',
    );
    expect(calls).toHaveLength(0);
    await adapter.verifyRemovedInstallation();
    await expect(adapter.probeRemovedToken()).rejects.toThrow(
      'INSTALLATION_REMOVED',
    );
    expect(calls.at(-1)).toEqual({
      method: 'POST',
      path: '/app/installations/2/access_tokens',
      body: { repository_ids: [3], permissions },
    });
    expect(adapter.verified).toBe(false);
    await expect(adapter.issue()).rejects.toThrow('IDENTITY_NOT_VERIFIED');
  });
  it.each([200, 401, 403, 500])(
    'does not label installation status %s as removed',
    async (status) => {
      const { adapter, calls } = removed({
        '/app/installations/2': { status, body: null, paginated: false },
      });
      await expect(adapter.verifyRemovedInstallation()).rejects.toThrow(
        'REMOVAL_NOT_CONFIRMED',
      );
      await expect(adapter.probeRemovedToken()).rejects.toThrow(
        'REMOVAL_NOT_VERIFIED',
      );
      expect(calls).toHaveLength(2);
    },
  );
  it.each([201, 401, 403, 500])(
    'does not label issuance status %s as expected denial',
    async (status) => {
      const { adapter } = removed({
        '/app/installations/2/access_tokens': {
          status,
          body: tokenResult(),
          paginated: false,
        },
      });
      await adapter.verifyRemovedInstallation();
      await expect(adapter.probeRemovedToken()).rejects.toThrow(
        'TOKEN_DENIAL_NOT_CONFIRMED',
      );
      expect(adapter.halted).toBe(true);
    },
  );
  it('stops before installation access if App scope exceeds expected removal state', async () => {
    const { adapter, calls } = removed({
      '/app': { status: 200, body: app, paginated: false },
    });
    await expect(adapter.verifyRemovedInstallation()).rejects.toThrow(
      'INSTALLATION_SCOPE_EXCEEDED',
    );
    expect(calls).toHaveLength(1);
  });
});

import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';

export class AppFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function requireCheck(
  condition: unknown,
  code: string,
): asserts condition {
  if (!condition) throw new AppFailure(code);
}
export function object(value: unknown): Record<string, unknown> {
  requireCheck(
    value && typeof value === 'object' && !Array.isArray(value),
    'INVALID_RESPONSE',
  );
  return Object.fromEntries(Object.entries(value));
}
export type AppConfig = {
  appId: number;
  installationId: number;
  repositoryId: number;
  owner: string;
  repository: string;
  privateKeyPath: string;
};
export type Authorization = {
  owner: string;
  repository: string;
  appSlug: string;
};
export const configDirectory = '/home/ubuntu/.config/deploydock/github-app';
function id(value: unknown) {
  const parsed =
    typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
      ? Number(value)
      : value;
  requireCheck(
    typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0,
    'INVALID_ID',
  );
  return parsed;
}
export function parseConfig(
  value: unknown,
  expected: Authorization,
): AppConfig {
  const data = object(value);
  requireCheck(
    /^[a-zA-Z0-9-]+$/.test(expected.owner) &&
      /^[a-zA-Z0-9_.-]+$/.test(expected.repository) &&
      /^[a-zA-Z0-9-]+$/.test(expected.appSlug),
    'INVALID_AUTHORIZATION',
  );
  requireCheck(
    data['owner'] === expected.owner &&
      data['repository'] === expected.repository,
    'CONFIG_IDENTITY_MISMATCH',
  );
  requireCheck(
    data['privateKeyPath'] === `${configDirectory}/private-key.pem`,
    'KEY_PATH_MISMATCH',
  );
  return {
    appId: id(data['appId']),
    installationId: id(data['installationId']),
    repositoryId: id(data['repositoryId']),
    owner: expected.owner,
    repository: expected.repository,
    privateKeyPath: data['privateKeyPath'],
  };
}
export async function secureRead(path: string) {
  requireCheck((await realpath(path)) === path, 'SYMLINK_DENIED');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    requireCheck(
      info.isFile() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o777) === 0o600 &&
        info.size <= 65536,
      'FILE_PERMISSIONS_DENIED',
    );
    return await file.readFile();
  } finally {
    await file.close();
  }
}
export async function loadPrivateIdentity(expected: Authorization) {
  requireCheck(
    process.platform === 'linux' &&
      hostname() === 'deploydock-test' &&
      process.getuid?.() === 1000,
    'VM_ONLY',
  );
  requireCheck(
    (await realpath(configDirectory)) === configDirectory,
    'CONFIG_DIRECTORY_DENIED',
  );
  const directory = await stat(configDirectory);
  requireCheck(
    directory.uid === 1000 && (directory.mode & 0o777) === 0o700,
    'DIRECTORY_PERMISSIONS_DENIED',
  );
  const config = parseConfig(
    JSON.parse(
      (await secureRead(`${configDirectory}/config.json`)).toString('utf8'),
    ),
    expected,
  );
  const pem = await secureRead(config.privateKeyPath);
  try {
    const key = createPrivateKey(pem);
    requireCheck(key.asymmetricKeyType === 'rsa', 'KEY_TYPE_DENIED');
    return { config, key };
  } finally {
    pem.fill(0);
  }
}
export function appJwt(key: KeyObject, appId: number, now = Date.now()) {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
  ).toString('base64url');
  const seconds = Math.floor(now / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iat: seconds - 60,
      exp: seconds + 540,
      iss: String(appId),
    }),
  ).toString('base64url');
  const input = `${header}.${payload}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}
export const permissions = { contents: 'read', metadata: 'read' };
export function checkPermissions(value: unknown) {
  const actual = object(value);
  requireCheck(
    Object.keys(actual).length === 2 &&
      actual['contents'] === 'read' &&
      actual['metadata'] === 'read',
    'PERMISSION_SCOPE_EXCEEDED',
  );
}
export type ApiResult = { status: number; body: unknown; paginated: boolean };
export type ApiTransport = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  credential: string,
  body?: object,
) => Promise<ApiResult>;
export const githubTransport: ApiTransport = async (
  method,
  path,
  credential,
  body,
) => {
  // Fixed origin, no redirects, no global credential/proxy configuration and bounded body/time.
  requireCheck(
    path.startsWith('/') && !path.startsWith('//') && !path.includes('..'),
    'API_PATH_DENIED',
  );
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'User-Agent': 'deploydock-m0-05-poc',
      Authorization: `Bearer ${credential}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  requireCheck(
    response.status < 300 || response.status >= 400,
    'API_REDIRECT_DENIED',
  );
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        throw new AppFailure('API_BODY_LIMIT');
      }
      chunks.push(part.value);
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    paginated: response.headers.has('link'),
  };
};
export class InstallationAdapter {
  halted = false;
  verified = false;
  private removalVerified = false;
  readonly statuses: { operation: string; status: number }[] = [];
  constructor(
    readonly config: AppConfig,
    readonly authorization: Authorization,
    readonly jwt: () => string,
    readonly transport: ApiTransport = githubTransport,
  ) {}
  private async call(
    operation: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    credential: string,
    body?: object,
  ) {
    requireCheck(!this.halted, 'ACCESS_HALTED');
    const result = await this.transport(method, path, credential, body);
    this.statuses.push({ operation, status: result.status });
    return result;
  }
  private guarded<T>(validate: () => T): T {
    try {
      return validate();
    } catch (error) {
      this.halted = true;
      throw error;
    }
  }
  private async verifyApp(expectedInstallations: number) {
    const app = await this.call('app.identity', 'GET', '/app', this.jwt());
    this.guarded(() => {
      requireCheck(app.status === 200, 'APP_IDENTITY_FAILED');
      const data = object(app.body);
      requireCheck(
        data['id'] === this.config.appId &&
          data['slug'] === this.authorization.appSlug &&
          object(data['owner'])['login'] === this.config.owner,
        'APP_IDENTITY_MISMATCH',
      );
      checkPermissions(data['permissions']);
      requireCheck(
        data['installations_count'] === undefined ||
          data['installations_count'] === expectedInstallations,
        'INSTALLATION_SCOPE_EXCEEDED',
      );
    });
  }
  async verifyIdentity() {
    await this.verifyApp(1);
    const install = await this.call(
      'installation.identity',
      'GET',
      `/app/installations/${this.config.installationId}`,
      this.jwt(),
    );
    this.guarded(() => {
      requireCheck(install.status === 200, 'INSTALLATION_IDENTITY_FAILED');
      const data = object(install.body);
      requireCheck(
        data['id'] === this.config.installationId &&
          data['app_id'] === this.config.appId &&
          data['app_slug'] === this.authorization.appSlug &&
          object(data['account'])['login'] === this.config.owner,
        'INSTALLATION_IDENTITY_MISMATCH',
      );
      requireCheck(
        data['repository_selection'] === 'selected' &&
          data['suspended_at'] === null,
        'INSTALLATION_SCOPE_EXCEEDED',
      );
      checkPermissions(data['permissions']);
    });
    this.verified = true;
  }
  async verifyRemovedInstallation() {
    this.verified = false;
    await this.verifyApp(0);
    const result = await this.call(
      'installation.removed',
      'GET',
      `/app/installations/${this.config.installationId}`,
      this.jwt(),
    );
    this.guarded(() =>
      requireCheck(result.status === 404, 'REMOVAL_NOT_CONFIRMED'),
    );
    this.removalVerified = true;
  }
  async probeRemovedToken(): Promise<string> {
    requireCheck(this.removalVerified && !this.halted, 'REMOVAL_NOT_VERIFIED');
    const result = await this.call(
      'removed.token.issue',
      'POST',
      `/app/installations/${this.config.installationId}/access_tokens`,
      this.jwt(),
      { repository_ids: [this.config.repositoryId], permissions },
    );
    this.guarded(() =>
      requireCheck(result.status === 404, 'TOKEN_DENIAL_NOT_CONFIRMED'),
    );
    throw new AppFailure('INSTALLATION_REMOVED');
  }
  private checkRepository(value: unknown) {
    const repo = object(value);
    requireCheck(
      repo['id'] === this.config.repositoryId &&
        repo['name'] === this.config.repository &&
        repo['full_name'] ===
          `${this.config.owner}/${this.config.repository}` &&
        repo['private'] === true &&
        object(repo['owner'])['login'] === this.config.owner,
      'REPOSITORY_SCOPE_EXCEEDED',
    );
  }
  async issue() {
    requireCheck(this.verified && !this.halted, 'IDENTITY_NOT_VERIFIED');
    const result = await this.call(
      'token.issue',
      'POST',
      `/app/installations/${this.config.installationId}/access_tokens`,
      this.jwt(),
      { repository_ids: [this.config.repositoryId], permissions },
    );
    return this.guarded(() => {
      requireCheck(result.status === 201, 'TOKEN_ISSUE_FAILED');
      const data = object(result.body);
      checkPermissions(data['permissions']);
      requireCheck(
        Array.isArray(data['repositories']) &&
          data['repositories'].length === 1 &&
          !result.paginated,
        'REPOSITORY_SCOPE_EXCEEDED',
      );
      this.checkRepository(data['repositories'][0]);
      requireCheck(
        typeof data['token'] === 'string' &&
          data['token'].length > 20 &&
          typeof data['expires_at'] === 'string',
        'INVALID_TOKEN_RESPONSE',
      );
      const expires = Date.parse(data['expires_at']);
      const seconds = (expires - Date.now()) / 1000;
      requireCheck(seconds > 30 && seconds <= 3660, 'TOKEN_EXPIRY_INVALID');
      return { token: data['token'], expiresAt: data['expires_at'], expires };
    });
  }
  async repositoryScope(token: string) {
    const result = await this.call(
      'token.repositories',
      'GET',
      '/installation/repositories?per_page=100',
      token,
    );
    this.guarded(() => {
      requireCheck(result.status === 200, 'TOKEN_ACCESS_FAILED');
      const data = object(result.body);
      requireCheck(
        data['total_count'] === 1 &&
          Array.isArray(data['repositories']) &&
          data['repositories'].length === 1 &&
          !result.paginated,
        'REPOSITORY_SCOPE_EXCEEDED',
      );
      this.checkRepository(data['repositories'][0]);
    });
  }
  async revoke(token: string) {
    const result = await this.call(
      'token.revoke',
      'DELETE',
      '/installation/token',
      token,
    );
    requireCheck(result.status === 204, 'TOKEN_REVOKE_FAILED');
  }
  async confirmDenied(token: string) {
    const result = await this.call(
      'token.denied',
      'GET',
      '/installation/repositories?per_page=100',
      token,
    );
    requireCheck(result.status === 401, 'REVOKED_TOKEN_STILL_ACTIVE');
    return result.status;
  }
}

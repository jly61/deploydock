import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { AuthStore, type pool } from './store.js';
import { startHttp } from './http.js';
import { command, cleanEnv } from './git.js';
import { cookie, digest, randomToken } from './security.js';

export async function identityExperiment(
  db: ReturnType<typeof pool>,
  configFile: string,
  root: string,
  evidence: Record<string, unknown>,
  secrets: string[],
  traces: string[],
) {
  const store = new AuthStore(db);
  const password = randomToken();
  secrets.push(password);
  const count = async (table: 'administrator' | 'audit' | 'business') =>
    (
      await db.query<{ value: number }>(
        table === 'business'
          ? 'SELECT value FROM business'
          : `SELECT count(*)::int AS value FROM ${table}`,
      )
    ).rows[0]?.value;
  await assert.rejects(
    store.initialize('admin', password, true),
    /INJECTED_BEFORE_COMMIT/,
  );
  assert.equal(await count('administrator'), 0);
  assert.equal(await count('audit'), 0);
  evidence['bootstrapRollback'] = {
    status: 'PASS',
    administrators: 0,
    audit: 0,
    injection: 'after insert and audit, before COMMIT',
  };
  const started = performance.now();
  const cli = fileURLToPath(new URL('./bootstrap.js', import.meta.url));
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, () =>
      command(
        process.execPath,
        [cli, configFile],
        root,
        cleanEnv(root),
        password,
      ),
    ),
  );
  traces.push(...outcomes);
  assert.equal(
    outcomes.filter((value) => value.trim() === 'INITIALIZED').length,
    1,
  );
  assert.equal(outcomes.filter((value) => value.trim() === 'CLOSED').length, 7);
  assert.equal(await count('administrator'), 1);
  assert.equal(await count('audit'), 1);
  assert.equal(
    (
      await command(
        process.execPath,
        [cli, configFile],
        root,
        cleanEnv(root),
        password,
      )
    ).trim(),
    'CLOSED',
  );
  evidence['bootstrapConcurrency'] = {
    status: 'PASS',
    processes: 8,
    successes: 1,
    closed: 7,
    elapsedMs: Math.round(performance.now() - started),
    restartCli: 'CLOSED',
    hash: 'Argon2id m=19456 KiB,t=2,p=1',
  };
  let http = await startHttp(store);
  const request = async (
    path: string,
    method = 'GET',
    session = '',
    csrf?: string,
    origin: string | null = http.origin,
    data?: object,
  ) => {
    const response = await fetch(http.origin + path, {
      method,
      headers: {
        ...(origin === null ? {} : { Origin: origin }),
        ...(session ? { Cookie: `dd_session=${session}` } : {}),
        ...(csrf === undefined ? {} : { 'X-CSRF-Token': csrf }),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const text = await response.text();
    traces.push(text);
    return {
      status: response.status,
      text,
      cookie: response.headers.get('set-cookie') ?? '',
    };
  };
  const login = async (old = '') => {
    const response = await request(
      '/login',
      'POST',
      old,
      undefined,
      http.origin,
      { name: 'admin', password },
    );
    assert.equal(response.status, 200);
    const token = /^dd_session=([^;]+)/.exec(response.cookie)?.[1];
    const parsed: unknown = JSON.parse(response.text);
    assert.ok(token);
    assert.ok(
      parsed &&
        typeof parsed === 'object' &&
        'csrf' in parsed &&
        typeof parsed.csrf === 'string',
    );
    // CSRF is intentionally returned to the authenticated client, not an App/password canary.
    secrets.push(token);
    return { token, csrf: parsed.csrf, cookie: response.cookie };
  };
  try {
    assert.equal((await request('/session')).status, 401);
    assert.equal((await request('/write', 'POST')).status, 401);
    assert.equal((await request('/initialize', 'POST')).status, 404);
    assert.equal(
      (
        await request('/login', 'POST', '', undefined, 'http://untrusted', {
          name: 'admin',
          password,
        })
      ).status,
      403,
    );
    const first = await login();
    const second = await login(first.token);
    assert.notEqual(first.token, second.token);
    assert.equal((await request('/session', 'GET', first.token)).status, 401);
    assert.equal((await request('/session', 'GET', second.token)).status, 200);
    assert.match(second.cookie, /HttpOnly/);
    assert.match(second.cookie, /SameSite=Strict/);
    assert.match(cookie('fixture', true), /; Secure/);
    await http.close();
    http = await startHttp(new AuthStore(db));
    assert.equal((await request('/session', 'GET', second.token)).status, 200);
    assert.equal((await request('/initialize', 'POST')).status, 404);
    evidence['sessionsPersistenceRotation'] = {
      status: 'PASS',
      oldSessionStatus: 401,
      newSessionStatus: 200,
      afterHttpRestart: 200,
      initializeAfterRestart: 404,
      httpOnly: true,
      sameSite: 'Strict',
      productionSecureConfiguration: 'PASS',
      realHttps: 'NOT RUN',
    };
    const rejects: {
      scenario: string;
      status: number;
      value: number | undefined;
    }[] = [];
    for (const [scenario, csrf, origin] of [
      ['missing-csrf', undefined, http.origin],
      ['wrong-csrf', 'wrong', http.origin],
      ['untrusted-origin', second.csrf, 'http://untrusted'],
      ['missing-origin', second.csrf, null],
    ] as const) {
      const response = await request(
        '/write',
        'POST',
        second.token,
        csrf,
        origin,
      );
      assert.equal(response.status, 403);
      assert.equal(await count('business'), 0);
      rejects.push({
        scenario,
        status: response.status,
        value: await count('business'),
      });
    }
    assert.equal(
      (await request('/write', 'POST', second.token, second.csrf)).status,
      200,
    );
    assert.equal(await count('business'), 1);
    evidence['httpCsrfOrigin'] = {
      status: 'PASS',
      rejects,
      authorizedWriteValue: 1,
      anonymousStatus: 401,
    };
    assert.equal(
      (await request('/logout', 'POST', second.token, second.csrf)).status,
      200,
    );
    assert.equal((await request('/session', 'GET', second.token)).status, 401);
    assert.equal(
      (await request('/write', 'POST', second.token, second.csrf)).status,
      401,
    );
    const third = await login();
    await store.revoke(third.token);
    assert.equal((await request('/session', 'GET', third.token)).status, 401);
    assert.equal(
      (await request('/write', 'POST', third.token, third.csrf)).status,
      401,
    );
    const fourth = await login();
    await db.query(
      "UPDATE sessions SET expires_at=now()+interval '100 milliseconds' WHERE token_hash=$1",
      [digest(fourth.token)],
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await request('/session', 'GET', fourth.token)).status, 401);
    assert.equal(
      (await request('/write', 'POST', fourth.token, fourth.csrf)).status,
      401,
    );
    assert.equal(await count('business'), 1);
    evidence['sessionEndings'] = {
      status: 'PASS',
      logout: 401,
      activeRevocation: 401,
      databaseExpiry: 401,
      unauthorizedWrites: 401,
      businessValue: 1,
    };
    // Expire only this new fixture's limiter window, then exercise real concurrent HTTP attempts.
    await db.query(
      "UPDATE login_limits SET until_at=now()-interval '1 second'",
    );
    const failures = await Promise.all(
      Array.from({ length: 10 }, () =>
        request('/login', 'POST', '', undefined, http.origin, {
          name: 'admin',
          password: 'incorrect-test-password',
        }),
      ),
    );
    assert.equal(failures.filter((result) => result.status === 401).length, 5);
    assert.equal(failures.filter((result) => result.status === 429).length, 5);
    await http.close();
    http = await startHttp(new AuthStore(db));
    assert.equal(
      (
        await request('/login', 'POST', '', undefined, http.origin, {
          name: 'admin',
          password,
        })
      ).status,
      429,
    );
    evidence['loginRateLimit'] = {
      status: 'PASS',
      concurrentRequests: 10,
      denied: 5,
      throttled: 5,
      afterRestart: 429,
      policy: 'global single-admin bucket: 5/min; no forwarded-IP trust',
    };
  } finally {
    await http.close();
  }
}

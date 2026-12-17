import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { deployErrorPoll } from './deploy-error-poll.js';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  // No VERCEL_TOKEN configured → graceful no-op (200), not a 500.
  // Exercises the early-return path without hitting Vercel API.
  delete process.env.VERCEL_TOKEN;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const makeCtx = () => {
  let captured: { body?: unknown; status?: number } = {};
  return {
    json: (body: unknown, status?: number) => {
      captured = { body, status: status ?? 200 };
      return captured;
    },
    get captured() { return captured; },
  } as unknown as Parameters<typeof deployErrorPoll>[0] & { readonly captured: { body: unknown; status: number } };
};

describe('GET/POST /cron/deploy-error-poll', () => {
  it('short-circuits with 200 no-op when VERCEL_TOKEN is missing', async () => {
    const ctx = makeCtx();
    await deployErrorPoll(ctx);
    const body = (ctx as any).captured.body as { action: string; message: string };
    expect((ctx as any).captured.status).toBe(200);
    expect(body.action).toBe('skipped');
    expect(body.message).toContain('VERCEL_TOKEN');
  });
});

describe('readVercelDeployments: one slow answer is not an outage', () => {
  const ok = () => new Response(JSON.stringify({ deployments: [] }), { status: 200 });
  const noSleep = async () => {};

  it('retries a timeout and returns the next clean read', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return ok();
    }) as typeof fetch;
    const { readVercelDeployments } = await import('./deploy-error-poll.js');
    const res = await readVercelDeployments('token', { fetchImpl, sleep: noSleep });
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('retries 429 and 5xx, but returns a 401 at once', async () => {
    const { readVercelDeployments } = await import('./deploy-error-poll.js');
    let calls = 0;
    const flaky = (async () => { calls += 1; return calls < 3 ? new Response('busy', { status: calls === 1 ? 429 : 503 }) : ok(); }) as typeof fetch;
    expect((await readVercelDeployments('token', { fetchImpl: flaky, sleep: noSleep })).ok).toBe(true);
    expect(calls).toBe(3);
    let denied = 0;
    const unauthorized = (async () => { denied += 1; return new Response('no', { status: 401 }); }) as typeof fetch;
    expect((await readVercelDeployments('token', { fetchImpl: unauthorized, sleep: noSleep })).status).toBe(401);
    expect(denied).toBe(1);
  });

  it('throws only after every attempt failed to answer', async () => {
    const { readVercelDeployments, VERCEL_READ_ATTEMPTS } = await import('./deploy-error-poll.js');
    let calls = 0;
    const down = (async () => { calls += 1; throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }) as typeof fetch;
    await expect(readVercelDeployments('token', { fetchImpl: down, sleep: noSleep })).rejects.toThrow('aborted');
    expect(calls).toBe(VERCEL_READ_ATTEMPTS);
  });
});

describe('extractDeploymentDiagnostics and formatDeployFailureMessage', () => {
  it('falls back to sanitized url when inspectorUrl is missing and bounds oversized error messages', async () => {
    const { extractDeploymentDiagnostics, formatDeployFailureMessage } = await import('./deploy-error-poll.js');
    const diagnostics = extractDeploymentDiagnostics({
      uid: 'dpl_url_fallback',
      state: 'BLOCKED',
      createdAt: Date.now(),
      url: 'hub-vanguard-fallback.vercel.app?token=should-strip&env=prod',
      inspectorUrl: null,
      errorCode: 'DEPLOYMENT_BLOCKED',
      errorMessage: 'X'.repeat(1500),
      meta: { githubCommitRef: 'main' },
    });
    expect(diagnostics.deploymentState).toBe('BLOCKED');
    expect(diagnostics.inspectorUrl).toBeNull();
    expect(diagnostics.url).toBe('hub-vanguard-fallback.vercel.app?env=prod');
    expect(diagnostics.errorMessage?.length).toBe(1000);
    expect(diagnostics.commitSha).toBeNull();
    expect(diagnostics.commitMessage).toBeNull();

    const message = formatDeployFailureMessage('dpl_url_fallback', diagnostics);
    expect(message).toContain('Deployment dpl_url_fallback settled as BLOCKED.');
    expect(message).toContain('Error [DEPLOYMENT_BLOCKED]:');
    expect(message).toContain('URL: hub-vanguard-fallback.vercel.app?env=prod');
    expect(message).not.toContain('should-strip');
  });

  it('formats cleanly when only errorCode or only errorMessage is present', async () => {
    const { formatDeployFailureMessage } = await import('./deploy-error-poll.js');
    const codeOnly = formatDeployFailureMessage('dpl_1', {
      deploymentState: 'ERROR',
      errorCode: 'BUILD_FAILED',
      errorMessage: null,
      inspectorUrl: null,
      url: null,
      commitSha: null,
      commitMessage: null,
    });
    expect(codeOnly).toBe('Deployment dpl_1 settled as ERROR. Error [BUILD_FAILED].');

    const msgOnly = formatDeployFailureMessage('dpl_2', {
      deploymentState: 'ERROR',
      errorCode: null,
      errorMessage: 'Module not found.\n',
      inspectorUrl: null,
      url: null,
      commitSha: 'abc1234',
      commitMessage: null,
    });
    expect(msgOnly).toBe('Deployment dpl_2 settled as ERROR for commit abc1234. Error: Module not found.');
  });
});

describe('probeProductionHealth closed-loop verified_recovery contract', () => {
  const noSleep = async () => {};
  const fixedNow = () => new Date('2026-12-17T02:30:00.000Z');
  const fullSha = 'aca9e1063f944cdc484f112233445566778899aa';

  it('returns health_verified: true with exact World Hub extractVerifiedRecovery fields on HTTP 200 ok + commitSha match', async () => {
    const {
      HEALTH_PROBE_TIMEOUT_MS,
      probeProductionHealth,
      resolveProductionHealthUrl,
    } = await import('./deploy-error-poll.js');
    expect(HEALTH_PROBE_TIMEOUT_MS).toBe(9_000);
    expect(resolveProductionHealthUrl()).toBe('https://smarter.poker/api/health');
    expect(resolveProductionHealthUrl({ baseUrl: 'https://staging.smarter.poker/' })).toBe(
      'https://staging.smarter.poker/api/health',
    );

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://smarter.poker/api/health');
      expect(init?.method).toBe('GET');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(
        JSON.stringify({ status: 'ok', commitSha: fullSha, version: fullSha }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const evidence = await probeProductionHealth(
      { commitSha: fullSha.toUpperCase(), deploymentId: 'dpl_ready_001' },
      { fetchImpl, sleep: noSleep, now: fixedNow },
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(evidence).toMatchObject({
      health_verified: true,
      commit_sha: fullSha,
      deployment_id: 'dpl_ready_001',
      health_status: 'ok',
      health_commit_match: true,
      verified_at: '2026-12-17T02:30:00.000Z',
      health_http_status: 200,
      health_commit_sha: fullSha,
    });
  });

  it('retries once on commitSha propagation lag or non-200 and verifies on the second attempt', async () => {
    const { probeProductionHealth } = await import('./deploy-error-poll.js');
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ status: 'ok', commitSha: '0000000000000000000000000000000000000000' }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ status: 'ok', commitSha: fullSha }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const evidence = await probeProductionHealth(
      { commitSha: fullSha, deploymentId: 'dpl_ready_002' },
      { fetchImpl, sleep, now: fixedNow, retryDelayMs: 25 },
    );

    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(25);
    expect(evidence.health_verified).toBe(true);
    expect(evidence.health_commit_match).toBe(true);
    expect(evidence.commit_sha).toBe(fullSha);
  });

  it('fails closed (health_verified: false) when /api/health stays degraded, mismatches commitSha, or times out', async () => {
    const { probeProductionHealth } = await import('./deploy-error-poll.js');

    // Case 1: degraded 503
    const degradedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'degraded', commitSha: fullSha }), { status: 503 }),
    ) as unknown as typeof fetch;
    const degraded = await probeProductionHealth(
      { commitSha: fullSha, deploymentId: 'dpl_ready_003' },
      { fetchImpl: degradedFetch, sleep: noSleep, now: fixedNow },
    );
    expect(degradedFetch).toHaveBeenCalledTimes(2);
    expect(degraded).toMatchObject({
      health_verified: false,
      commit_sha: fullSha,
      deployment_id: 'dpl_ready_003',
      health_status: 'degraded',
      health_commit_match: true,
      health_http_status: 503,
    });

    // Case 2: HTTP 200 ok but wrong commitSha persists across retry
    const mismatchFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', commitSha: 'deadbeef1234567' }), { status: 200 }),
    ) as unknown as typeof fetch;
    const mismatch = await probeProductionHealth(
      { commitSha: fullSha, deploymentId: 'dpl_ready_004' },
      { fetchImpl: mismatchFetch, sleep: noSleep, now: fixedNow },
    );
    expect(mismatchFetch).toHaveBeenCalledTimes(2);
    expect(mismatch).toMatchObject({
      health_verified: false,
      commit_sha: fullSha,
      deployment_id: 'dpl_ready_004',
      health_status: 'ok',
      health_commit_match: false,
    });

    // Case 3: network/abort error
    const downFetch = vi.fn(async () => {
      throw new Error('connect ETIMEDOUT');
    }) as unknown as typeof fetch;
    const down = await probeProductionHealth(
      { commitSha: fullSha, deploymentId: 'dpl_ready_005' },
      { fetchImpl: downFetch, sleep: noSleep, now: fixedNow },
    );
    expect(downFetch).toHaveBeenCalledTimes(2);
    expect(down).toMatchObject({
      health_verified: false,
      commit_sha: fullSha,
      deployment_id: 'dpl_ready_005',
      health_status: null,
      health_commit_match: false,
      probe_error: 'connect ETIMEDOUT',
    });
  });

  it('verifies when expected commitSha is absent and /api/health returns HTTP 200 ok with live commitSha', async () => {
    const { probeProductionHealth } = await import('./deploy-error-poll.js');
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', commitSha: fullSha }), { status: 200 }),
    ) as unknown as typeof fetch;

    const evidence = await probeProductionHealth(
      { commitSha: null, deploymentId: 'dpl_ready_006' },
      { fetchImpl, sleep: noSleep, now: fixedNow },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(evidence).toMatchObject({
      health_verified: true,
      commit_sha: fullSha,
      deployment_id: 'dpl_ready_006',
      health_status: 'ok',
      health_commit_match: true,
    });
  });
});

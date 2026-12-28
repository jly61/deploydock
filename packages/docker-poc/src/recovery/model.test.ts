import { describe, expect, it } from 'vitest';
import { capacity, recoveryDecision, rollbackPreflight } from './model.js';
describe('recovery refuses uncertain effects', () => {
  const evidence = {
    executorStopped: true,
    callStatus: 'completed' as const,
    intent: true,
    targetVerified: true,
    unchanged: false,
    dataProven: true,
  };
  it('requires stopped executor and proven data, even when healthy', () => {
    expect(recoveryDecision({ ...evidence, executorStopped: false })).toBe(
      'ReconciliationRequired',
    );
    expect(recoveryDecision({ ...evidence, dataProven: false })).toBe(
      'ReconciliationRequired',
    );
    expect(recoveryDecision({ ...evidence, targetVerified: false })).toBe(
      'ReconciliationRequired',
    );
    expect(recoveryDecision(evidence)).toBe('Succeeded');
  });
  it('only cancels confirmed unstarted work', () => {
    expect(
      recoveryDecision({ ...evidence, callStatus: 'zero', unchanged: true }),
    ).toBe('Cancelled');
    expect(
      recoveryDecision({
        ...evidence,
        callStatus: 'completed' as const,
        unchanged: true,
        targetVerified: false,
      }),
    ).toBe('ReconciliationRequired');
  });
  it('rejects rollback prerequisites and insufficient capacity', () => {
    const input = {
      historicalVerified: true,
      artifactPresent: true,
      configPresent: true,
      credentialActive: true,
      compatibility: 'compatible',
      volumeMatches: true,
    };
    expect(rollbackPreflight(input)).toBeUndefined();
    for (const key of [
      'historicalVerified',
      'artifactPresent',
      'configPresent',
      'credentialActive',
      'volumeMatches',
    ] as const)
      expect(rollbackPreflight({ ...input, [key]: false })).toBeDefined();
    for (const compatibility of ['unknown', 'incompatible'])
      expect(rollbackPreflight({ ...input, compatibility })).toBe(
        'DATA_COMPATIBILITY_UNPROVEN',
      );
    expect(() => capacity(1024)).toThrow('CAPACITY_REFUSED');
  });
});

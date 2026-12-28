import { z } from 'zod';
import type { CallStatus } from './calls.js';
export const artifactSchema = z
  .object({
    version: z.enum(['A', 'B']),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    tag: z.string().regex(/^ddm004-[a-f0-9]{16}:(?:[ab]|isolated-copy)$/),
    databaseImage: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    configVersion: z.literal('config-1'),
    configDigests: z
      .object({
        primary: z.string().regex(/^[a-f0-9]{64}$/),
        peer: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    pipelineVersion: z.literal('pipeline-1'),
    credentialVersion: z.literal('fixture-1'),
    compatibility: z.literal('additive-v1'),
  })
  .strict();
export type Artifact = z.infer<typeof artifactSchema>;
export function rollbackPreflight(input: {
  historicalVerified: boolean;
  artifactPresent: boolean;
  configPresent: boolean;
  credentialActive: boolean;
  compatibility: string;
  volumeMatches: boolean;
}): string | undefined {
  if (!input.historicalVerified) return 'HISTORY_UNVERIFIED';
  if (!input.artifactPresent) return 'ARTIFACT_MISSING';
  if (!input.configPresent) return 'CONFIG_MISSING';
  if (!input.credentialActive) return 'CREDENTIAL_REVOKED';
  if (input.compatibility !== 'compatible')
    return 'DATA_COMPATIBILITY_UNPROVEN';
  if (!input.volumeMatches) return 'VOLUME_CHANGED';
  return undefined;
}
export function recoveryDecision(input: {
  executorStopped: boolean;
  callStatus: CallStatus;
  intent: boolean;
  targetVerified: boolean;
  unchanged: boolean;
  dataProven: boolean;
}): 'Succeeded' | 'Cancelled' | 'ReconciliationRequired' {
  if (!input.executorStopped || !input.dataProven)
    return 'ReconciliationRequired';
  if (input.callStatus === 'zero' && input.unchanged) return 'Cancelled';
  if (input.intent && input.callStatus === 'completed' && input.targetVerified)
    return 'Succeeded';
  return 'ReconciliationRequired';
}
export function capacity(available: number, minimum = 8 * 1024 ** 3) {
  if (available < minimum) throw new Error('CAPACITY_REFUSED');
}

import { Rpc } from '@opencode/plugin/rpc'
import { z } from 'zod'

export const health = z.strictObject({
  protocol: z.literal(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).max(32),
  server: z.literal('ready'),
  storage: z.enum(['ready', 'unavailable']),
})

export const doctor = health.extend({
  finding: z.enum(['ok', 'driver unavailable', 'path unavailable', 'database unavailable',
    'newer schema', 'invalid schema', 'FTS5 unavailable', 'WAL unavailable',
    'lifecycle unavailable', 'skills unavailable']),
  controls: z.enum(['locked', 'local-only']),
  platform: z.string().min(1).max(64),
  supportLevel: z.enum(['verified', 'unverified', 'locked']),
  controlsReason: z.enum([
    'ok',
    'storage-unavailable',
    'no-project-directory',
    'scope-unavailable',
    'unsupported-platform',
    'ipc-start-failed',
  ]),
  eventStream: z.enum(['active', 'dead', 'unavailable']).optional(),
  lastDegradedCode: z.string().max(64).optional(),
  abnormalExit: z.boolean().optional(),
  walPending: z.boolean().optional(),
  outdatedArtifactsCount: z.number().int().nonnegative().optional(),
})

export const novera = Rpc.define({
  id: 'novera',
  methods: {
    status: { input: z.strictObject({}), output: health, errors: {} },
    doctorSummary: { input: z.strictObject({}), output: doctor, errors: {} },
  },
  events: {},
})

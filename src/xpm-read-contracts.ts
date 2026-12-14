import { z } from 'zod';

export const xpmReadScopes = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
] as const;

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const uuid = z.string().uuid();
const scopes = z.array(z.enum(xpmReadScopes));
const choice = z.object({
  connectionId: uuid,
  tenantId: uuid,
  tenantName: z.string().max(240).nullable(),
  tenantType: z.literal('PRACTICEMANAGER'),
});
const connection = z
  .object({
    connected: z.boolean(),
    reconnectRequired: z.boolean(),
    tenantId: uuid.nullable(),
    tenantName: z.string().max(240).nullable(),
    tenantType: z.literal('PRACTICEMANAGER').nullable(),
    revision: integer,
    grantedScopes: scopes,
    throttleUntil: integer,
  })
  .refine((value) => !value.connected || (value.tenantId && value.tenantType));

const proof = z
  .object({
    id: uuid,
    tenant_id: uuid,
    connection_revision: integer,
    status: z.enum(['running', 'completed', 'failed']),
    started_at: integer,
    finished_at: integer.nullable(),
    client_count: integer.nullable(),
    job_count: integer.nullable(),
    error_code: z.string().max(80).nullable(),
  })
  .refine(
    (value) =>
      value.status !== 'completed' ||
      (value.client_count !== null && value.job_count !== null && value.finished_at !== null),
  );

// Strip unneeded fields instead of retaining server internals in browser state.
export const xpmReadStatusSchema = z.object({
  readOnly: z.literal(true),
  coverage: z.literal('bounded-response-only'),
  catalogueComplete: z.literal(false),
  enabled: z.boolean(),
  configured: z.boolean(),
  allowedScopes: scopes,
  connection: connection.nullable(),
  pending: z
    .array(z.object({ pendingId: uuid, expiresAt: integer, choices: z.array(choice).max(1000) }))
    .max(10),
  latestProof: proof.nullable().default(null),
});

export const xpmReadProofSchema = z.object({
  id: uuid,
  status: z.literal('completed'),
  readOnly: z.literal(true),
  tenantId: uuid,
  tenantType: z.literal('PRACTICEMANAGER'),
  connectionRevision: integer,
  clients: z.object({ count: integer, paginationPresent: z.boolean() }),
  jobs: z.object({ count: integer, paginationPresent: z.boolean() }),
  catalogueComplete: z.literal(false),
  coverage: z.literal('bounded-response-only'),
  minimalProjectionVerified: z.literal(true),
  paginationFollowed: z.literal(false),
});

export type XpmReadStatus = z.infer<typeof xpmReadStatusSchema>;
export type XpmPracticeChoice = z.infer<typeof choice>;
export interface XpmPracticeSelection {
  pendingId: string;
  tenantId: string;
  confirmation: string;
}
export interface XpmProofRequest {
  tenantId: string;
  expectedRevision: number;
}

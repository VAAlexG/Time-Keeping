import { z } from 'zod';
import { parseLocalDateTime, toLocalInput } from '../time';
import { requireAdmin, type XpmActor, type XpmEnv, XpmProblem } from '../xpm/types';
import { pilotReport } from './pilot-report';
import { reportRange } from './report';
import type {
  ClientGroup,
  GroupMember,
  PilotAction,
  PilotData,
  PilotEntry,
  PilotRequest,
} from './types';

const TEST_ORIGIN = 'https://xpm-read-test.versatiletimekeeping.com.au';
const MAX_CLIENTS = 10;
const MAX_ENTRIES = 250;
const MAX_NOTE = 240;

// The host, runtime callback and all delivery switches must agree. Request bodies
// cannot change any of these. This module uses only local D1 data and no provider.
export function pilotEnabled(env: XpmEnv, url: string) {
  return (
    new URL(url).origin === TEST_ORIGIN &&
    env.XPM_REDIRECT_URI === TEST_ORIGIN + '/api/xpm/oauth/callback' &&
    env.XPM_ENABLED === 'true' &&
    env.XPM_CATALOGUE_ENABLED === 'true' &&
    env.XPM_TIME_ENABLED === 'false' &&
    env.XERO_ENABLED === 'false' &&
    env.XPM_READ_ENABLED === 'false' &&
    env.XPM_CONSENT_RESET_ENABLED === 'false'
  );
}

const revision = z.number().int().nonnegative();
const versions = {
  expectedRevision: revision,
  expectedDirectoryRevision: revision,
  expectedConnectionRevision: revision,
};
const clientUuid = z
  .string()
  .regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
  .toLowerCase();
const entryFields = {
  clientUuid,
  note: z.string().max(MAX_NOTE).trim(),
  billable: z.boolean(),
};
const requestSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...versions, action: z.enum(['select', 'deselect']), clientUuid }),
  z.strictObject({
    ...versions,
    action: z.literal('manual'),
    ...entryFields,
    startLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    durationMinutes: z.number().int().min(1).max(1440),
  }),
  z.strictObject({ ...versions, action: z.literal('start'), ...entryFields }),
  z.strictObject({ ...versions, action: z.enum(['stop', 'delete']), entryId: z.string().uuid() }),
  z.strictObject({ ...versions, action: z.literal('reset'), confirm: z.literal(true) }),
]);

type Directory = {
  tenant_id: string;
  connection_id: string;
  connection_revision: number;
  directory_revision: number;
  synced_at: number;
  groups_json: string;
  revision: number;
  selected_json: string | null;
  entries_json: string | null;
};
type Selection = Pick<GroupMember, 'uuid' | 'name'>;
interface Session {
  selected: Selection[];
  entries: PilotEntry[];
}
const match = `x.id=1 AND x.connected=1 AND x.reconnect_required=0 AND s.id=1 AND s.revision>0
  AND x.connection_revision=s.connection_revision AND x.connection_id=s.connection_id
  AND x.tenant_id=s.tenant_id`;

function conflict(message: string): never {
  throw new XpmProblem('PILOT_CONFLICT', message, 409);
}

function stale(): never {
  throw new XpmProblem(
    'PILOT_CHANGED',
    'The pilot or saved directory changed. Refresh before continuing.',
    409,
  );
}

function dateMillis(input: string): number {
  try {
    const value = parseLocalDateTime(input);
    if (toLocalInput(value.toISOString()) === input) return value.getTime();
  } catch {
    // Return the same safe validation error for invalid dates and times.
  }
  throw new XpmProblem('PILOT_DATE', 'Choose a valid Brisbane date and start time.', 400);
}

function change(
  session: Session,
  input: PilotAction,
  members: Map<string, GroupMember>,
  now: number,
) {
  const { selected, entries } = session;
  switch (input.action) {
    case 'reset':
      session.entries = [];
      session.selected = [];
      break;
    case 'select': {
      const member = members.get(input.clientUuid);
      if (!member?.active) conflict('Choose an active member of a saved group.');
      if (selected.some((item) => item.uuid === member.uuid))
        conflict('This client is already in your pilot.');
      if (selected.length >= MAX_CLIENTS) conflict('Choose up to 10 pilot clients.');
      selected.push({ uuid: member.uuid, name: member.name });
      break;
    }
    case 'deselect':
      if (entries.some((item) => item.clientUuid === input.clientUuid))
        conflict('Remove this client’s pilot entries before deselecting them.');
      if (!selected.some((item) => item.uuid === input.clientUuid))
        conflict('This client is outside your pilot.');
      session.selected = selected.filter((item) => item.uuid !== input.clientUuid);
      break;
    case 'delete':
      if (!entries.some((item) => item.id === input.entryId))
        conflict('This pilot entry is unavailable.');
      session.entries = entries.filter((item) => item.id !== input.entryId);
      break;
    case 'stop': {
      const timer = entries.find((item) => item.id === input.entryId && item.endAt === null);
      if (!timer) conflict('This pilot timer is no longer running.');
      if (now <= timer.startAt) conflict('The timer has not advanced yet. Refresh and try again.');
      timer.endAt = now;
      break;
    }
    case 'manual':
    case 'start': {
      if (
        !members.get(input.clientUuid)?.active ||
        !selected.some((item) => item.uuid === input.clientUuid)
      )
        conflict('Choose an active client in your pilot.');
      if (entries.length >= MAX_ENTRIES)
        conflict('The pilot holds up to 250 entries. Remove an entry before adding more.');
      const startAt = input.action === 'manual' ? dateMillis(input.startLocal) : now;
      const endAt = input.action === 'manual' ? startAt + input.durationMinutes * 60_000 : null;
      if (
        entries.some(
          (item) => item.startAt < (endAt ?? Infinity) && (item.endAt ?? Infinity) > startAt,
        )
      )
        conflict(
          'This time overlaps another pilot entry or timer. Choose a different time or stop your timer.',
        );
      entries.unshift({
        id: crypto.randomUUID(),
        clientUuid: input.clientUuid,
        startAt,
        endAt,
        billable: input.billable,
        note: input.note,
      });
      break;
    }
  }
}

// A single statement publishes a complete change. Both the first INSERT and any
// later UPDATE compare against the same directory, grant and actor revision.
async function save(
  db: D1Database,
  actorId: string,
  state: Directory,
  session: Session,
  now: number,
) {
  const saved = await db
    .prepare(
      `INSERT INTO xpm_group_pilots
      (actor_id,tenant_id,connection_id,connection_revision,revision,selected_json,entries_json,updated_at)
     SELECT ?1,x.tenant_id,x.connection_id,x.connection_revision,?2+1,?3,?4,?5
     FROM xpm_connection x,xpm_client_groups s WHERE ${match}
       AND s.revision=?6 AND x.tenant_id=?7 AND x.connection_id=?8 AND x.connection_revision=?9
       AND COALESCE((SELECT revision FROM xpm_group_pilots WHERE actor_id=?1),0)=?2
     ON CONFLICT(actor_id) DO UPDATE SET revision=excluded.revision,
       selected_json=excluded.selected_json,entries_json=excluded.entries_json,updated_at=excluded.updated_at
     WHERE xpm_group_pilots.revision=?2 AND xpm_group_pilots.connection_revision=?9
       AND xpm_group_pilots.tenant_id=?7 AND xpm_group_pilots.connection_id=?8
     RETURNING revision`,
    )
    .bind(
      actorId,
      state.revision,
      JSON.stringify(session.selected),
      JSON.stringify(session.entries),
      now,
      state.directory_revision,
      state.tenant_id,
      state.connection_id,
      state.connection_revision,
    )
    .first<{ revision: number }>();
  if (!saved) stale();
  return saved.revision;
}

export async function runPilot(
  env: XpmEnv,
  actor: XpmActor,
  url: string,
  range: { from: string; to: string },
  mutation?: { body: unknown },
  clock: () => number = Date.now,
): Promise<PilotData> {
  if (!pilotEnabled(env, url))
    throw new XpmProblem('PILOT_DISABLED', 'Pilot mode is unavailable here.', 404);
  requireAdmin(actor);
  reportRange(range);
  let input: PilotRequest | undefined;
  if (mutation) {
    const checked = requestSchema.safeParse(mutation.body);
    if (!checked.success)
      throw new XpmProblem(
        'PILOT_INPUT',
        'Check the pilot selection, time and current revision.',
        400,
      );
    input = checked.data;
  }
  const state = await env.DB.prepare(
    `SELECT x.tenant_id,x.connection_id,x.connection_revision,s.revision AS directory_revision,
       s.synced_at,s.groups_json,COALESCE(p.revision,0) AS revision,p.selected_json,p.entries_json
     FROM xpm_connection x JOIN xpm_client_groups s ON ${match}
     LEFT JOIN xpm_group_pilots p ON p.actor_id=? AND p.tenant_id=x.tenant_id
       AND p.connection_id=x.connection_id AND p.connection_revision=x.connection_revision`,
  )
    .bind(actor.id)
    .first<Directory>();
  if (!state)
    conflict('Pilot mode needs a saved client group directory for the connected practice.');
  if (
    input &&
    (input.expectedRevision !== state.revision ||
      input.expectedDirectoryRevision !== state.directory_revision ||
      input.expectedConnectionRevision !== state.connection_revision)
  )
    stale();
  const groups: ClientGroup[] = JSON.parse(state.groups_json);
  const members = new Map<string, GroupMember>();
  for (const group of groups) for (const client of group.clients) members.set(client.uuid, client);
  const session: Session = {
    selected: JSON.parse(state.selected_json ?? '[]'),
    entries: JSON.parse(state.entries_json ?? '[]'),
  };
  let current = state.revision;
  if (input) {
    const now = clock();
    change(session, input, members, now);
    current = await save(env.DB, actor.id, state, session, now);
  }
  return {
    ...range,
    connectionRevision: state.connection_revision,
    directoryRevision: state.directory_revision,
    revision: current,
    syncedAt: state.synced_at,
    selected: session.selected.map((item) => ({
      uuid: item.uuid,
      name: members.get(item.uuid)?.name ?? item.name,
      active: members.get(item.uuid)?.active === true,
    })),
    entries: session.entries,
    groups: pilotReport(
      groups,
      session.selected.map((item) => item.uuid),
      session.entries,
      range,
    ),
  };
}

import { z } from 'zod';
import { parseLocalDateTime, toLocalInput } from '../time';
import { requireAdmin, type XpmActor, type XpmEnv, XpmProblem } from '../xpm/types';
import { pilotReport, pilotTimes } from './pilot-report';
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

const rosterSchema = z
  .array(
    z.strictObject({
      email: z.string().trim().toLowerCase().email(),
      name: z.string().trim().min(1).max(64),
    }),
  )
  .length(2);

// A fixed private roster, never an administrator-supplied request parameter.
// An invalid setting cannot enable team access or share an administrator's data.
export function pilotTeam(env: XpmEnv, email: string) {
  if (!env.XPM_PILOT_TEAM) return;
  try {
    const roster = rosterSchema.parse(JSON.parse(env.XPM_PILOT_TEAM));
    if (
      roster[0].email === roster[1].email ||
      roster[0].name.toLowerCase() === roster[1].name.toLowerCase()
    )
      return;
    const team = roster.map((person, i) => ({
      ...person,
      staffId: `staff-${i + 1}`,
      self: person.email === email.trim().toLowerCase(),
    }));
    if (team.some((person) => person.self)) return team;
  } catch {
    return;
  }
}

export function restrictToPilot(env: XpmEnv, url: string, role: string) {
  // Removing or breaking the roster must never grant normal employee access.
  return (
    role !== 'admin' &&
    (new URL(url).origin === TEST_ORIGIN ||
      env.XPM_REDIRECT_URI === TEST_ORIGIN + '/api/xpm/oauth/callback')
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
const manualFields = {
  ...entryFields,
  startLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  durationMinutes: z.number().int().min(1).max(1440),
};
const entryId = z.string().uuid();
const requestSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...versions, action: z.enum(['select', 'deselect']), clientUuid }),
  z.strictObject({ ...versions, action: z.literal('manual'), ...manualFields }),
  z.strictObject({ ...versions, action: z.literal('edit'), entryId, ...manualFields }),
  z.strictObject({
    ...versions,
    action: z.literal('annotate'),
    entryId,
    note: entryFields.note,
    billable: entryFields.billable,
  }),
  z.strictObject({ ...versions, action: z.literal('start'), ...entryFields }),
  z.strictObject({ ...versions, action: z.enum(['stop', 'delete']), entryId }),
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
  peer_selected: string | null;
  peer_entries: string | null;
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
      timer.source = 'timer';
      timer.endAt = now;
      break;
    }
    case 'annotate': {
      const entry = entries.find((item) => item.id === input.entryId);
      if (!entry || entry.endAt === null) conflict('This completed pilot entry is unavailable.');
      entry.note = input.note;
      entry.billable = input.billable;
      break;
    }
    case 'edit':
    case 'manual':
    case 'start': {
      const existing =
        input.action === 'edit' ? entries.find((item) => item.id === input.entryId) : undefined;
      if (
        input.action === 'edit' &&
        (!existing ||
          existing.endAt === null ||
          existing.source === 'timer' ||
          existing.startAt % 60_000 !== 0 ||
          existing.endAt % 60_000 !== 0 ||
          existing.endAt - existing.startAt > 1440 * 60_000)
      )
        conflict('Choose a completed manual entry to change its time.');
      if (
        !members.get(input.clientUuid)?.active ||
        !selected.some((item) => item.uuid === input.clientUuid)
      )
        conflict('Choose an active client in your pilot.');
      if (!existing && entries.length >= MAX_ENTRIES)
        conflict('The pilot holds up to 250 entries. Remove an entry before adding more.');
      const startAt = input.action === 'start' ? now : dateMillis(input.startLocal);
      const endAt = input.action === 'start' ? null : startAt + input.durationMinutes * 60_000;
      if (
        entries.some(
          (item) =>
            item !== existing &&
            item.startAt < (endAt ?? Infinity) &&
            (item.endAt ?? Infinity) > startAt,
        )
      )
        conflict(
          'This time overlaps another pilot entry or timer. Choose a different time or stop your timer.',
        );
      const updated: PilotEntry = {
        id: existing?.id ?? crypto.randomUUID(),
        source: input.action === 'start' ? 'timer' : 'manual',
        clientUuid: input.clientUuid,
        startAt,
        endAt,
        billable: input.billable,
        note: input.note,
      };
      if (existing) Object.assign(existing, updated);
      else entries.unshift(updated);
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
  const team = pilotTeam(env, actor.email);
  if (!team) requireAdmin(actor);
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
       s.synced_at,s.groups_json,COALESCE(p.revision,0) AS revision,p.selected_json,p.entries_json,
       peer.selected_json AS peer_selected,peer.entries_json AS peer_entries
     FROM xpm_connection x JOIN xpm_client_groups s ON ${match}
     LEFT JOIN xpm_group_pilots p ON p.actor_id=? AND p.tenant_id=x.tenant_id
       AND p.connection_id=x.connection_id AND p.connection_revision=x.connection_revision
     LEFT JOIN users u ON u.email=? COLLATE NOCASE AND u.id<>?
     LEFT JOIN xpm_group_pilots peer ON peer.actor_id=u.id AND peer.tenant_id=x.tenant_id
       AND peer.connection_id=x.connection_id AND peer.connection_revision=x.connection_revision`,
  )
    .bind(actor.id, team?.find((person) => !person.self)?.email ?? null, actor.id)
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
    // Never spread the roster or another person's entries into a response.
    team: team?.map(({ staffId, name, self }) => {
      const selected: Selection[] = self
        ? session.selected
        : JSON.parse(state.peer_selected ?? '[]');
      const entries: PilotEntry[] = self ? session.entries : JSON.parse(state.peer_entries ?? '[]');
      const totals = pilotTimes(
        selected.map((item) => item.uuid).filter((uuid) => members.has(uuid)),
        entries,
        range,
      );
      return {
        staffId,
        name,
        self,
        clients: Array.from(totals, ([uuid, time]) => ({ uuid, time })),
      };
    }),
    groups: pilotReport(
      groups,
      session.selected.map((item) => item.uuid),
      session.entries,
      range,
    ),
  };
}

export interface GroupReport {
  enabled: boolean;
  connectionRevision: number | null;
  syncedAt: number | null;
  revision: number;
  groups: ClientGroup[];
  staff?: GroupStaff[];
  from: string;
  to: string;
}
export interface ClientGroup {
  uuid: string;
  name: string;
  clients: GroupMember[];
}
export interface GroupMember {
  /** Missing only for snapshots collected before the active list check. */
  active?: boolean;
  uuid: string;
  name: string;
  time: GroupTime | null;
}
export interface GroupTime {
  localId: string;
  entryCount: number;
  billableMs: number;
  nonBillableMs: number;
}
export interface GroupStaff {
  staffId: string;
  name: string;
  clients: { uuid: string; time: GroupTime }[];
}
export interface GroupOption {
  uuid: string;
  name: string;
  clientIds: string[];
}

export interface PilotEntry {
  source?: 'manual' | 'timer';
  id: string;
  clientUuid: string;
  startAt: number;
  endAt: number | null;
  billable: boolean;
  note: string;
}
export interface PilotStaff extends GroupStaff {
  self: boolean;
}
export interface PilotData {
  team?: PilotStaff[];
  from: string;
  to: string;
  connectionRevision: number;
  directoryRevision: number;
  revision: number;
  syncedAt: number;
  groups: ClientGroup[];
  selected: { uuid: string; name: string; active: boolean }[];
  entries: PilotEntry[];
}
export type PilotAction =
  | { action: 'select' | 'deselect'; clientUuid: string }
  | { action: 'annotate'; entryId: string; billable: boolean; note: string }
  | (({ action: 'manual' } | { action: 'edit'; entryId: string }) & {
      clientUuid: string;
      startLocal: string;
      durationMinutes: number;
      billable: boolean;
      note: string;
    })
  | { action: 'start'; clientUuid: string; billable: boolean; note: string }
  | { action: 'stop' | 'delete'; entryId: string }
  | { action: 'reset'; confirm: true };
export type PilotRequest = PilotAction & {
  expectedRevision: number;
  expectedDirectoryRevision: number;
  expectedConnectionRevision: number;
};

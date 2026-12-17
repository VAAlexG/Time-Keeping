export interface GroupReport {
  enabled: boolean;
  connectionRevision: number | null;
  syncedAt: number | null;
  revision: number;
  groups: ClientGroup[];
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
export interface GroupOption {
  uuid: string;
  name: string;
  clientIds: string[];
}

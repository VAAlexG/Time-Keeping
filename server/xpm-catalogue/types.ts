/** Internal transport input. Obtain this from the reviewed server-side XPM connection. */
export interface CatalogueAuth {
  readonly token: string;
  readonly tenantId: string;
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly scopes: readonly string[];
  /** Explicit server-side runtime grant; the default retains the narrow read-proof policy. */
  readonly scopeProfile?: 'read' | 'runtime';
  /** Set by the runtime credential verifier only. */
  readonly catalogueOnly?: boolean;
}

export interface CatalogueLimits {
  pageSize: number;
  maxClientPages: number;
  maxClients: number;
  maxCurrentJobs: number;
  maxResponseBytes: number;
  maxTotalResponseBytes: number;
}

export interface CatalogueClient {
  readonly clientUuid: string;
  readonly name: string;
  /** Missing and empty codes are distinct; neither is used as identity. */
  readonly clientCode: string | null;
  readonly exportCode: string | null;
  /** The endpoint excludes archived/deleted clients; omitted flags remain unknown. */
  readonly isArchived: false | null;
  readonly isDeleted: false | null;
}

export interface CatalogueCurrentJob {
  readonly jobUuid: string;
  /** Human job number (XPM's `id`), never substituted for the UUID. */
  readonly jobNumber: string;
  readonly name: string;
  readonly state: string | null;
  readonly clientUuid: string;
  readonly clientName: string;
}

/** Complete only for the two documented endpoint scopes, not historical XPM data. */
export interface CatalogueSnapshot {
  readonly schemaVersion: 1;
  readonly source: 'xpm';
  readonly tenantType: 'PRACTICEMANAGER';
  readonly tenantId: string;
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly scope: {
    readonly clients: 'nonArchivedNonDeleted';
    readonly jobs: 'current';
  };
  readonly endpointTraversalComplete: true;
  /** Separate requests are not a provider transaction or a historical inventory. */
  readonly pointInTime: false;
  readonly authoritativeForDeactivation: false;
  readonly startedAt: number;
  readonly completedAt: number;
  readonly clientPages: number;
  /** Exact active parents recovered through bounded individual UUID reads. */
  readonly supplementalClientReads: number;
  readonly requests: number;
  readonly responseBytes: number;
  readonly clients: readonly CatalogueClient[];
  readonly currentJobs: readonly CatalogueCurrentJob[];
}

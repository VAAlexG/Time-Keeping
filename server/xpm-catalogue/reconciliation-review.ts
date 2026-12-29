/** Server-only provenance for a bulk "new record" decision; manual decisions remain null. */
export const BULK_CREATE_REVIEW = 'xpm-bulk-create-v1';

export function bulkCreateFingerprint(localRevision: number, parentLocalId: string | null) {
  return JSON.stringify([BULK_CREATE_REVIEW, localRevision, parentLocalId]);
}

export function readBulkCreateFingerprint(value: string | null) {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== BULK_CREATE_REVIEW ||
      !Number.isSafeInteger(parsed[1]) ||
      parsed[1] < 0 ||
      (parsed[2] !== null &&
        (typeof parsed[2] !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(parsed[2])))
    )
      return null;
    return { localRevision: parsed[1] as number, parentLocalId: parsed[2] as string | null };
  } catch {
    return null;
  }
}

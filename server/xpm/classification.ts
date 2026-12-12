import type { WorkClassificationInput } from '../types';
import { assertCurrentXpmSelection } from '../xpm-catalogue/selection';
import { catalogueSource } from '../xpm-catalogue/source';
import { XpmProblem } from './types';

/** Capture before reading display snapshots, then execute in the same batch as the local write. */
export async function prepareCatalogueClassification(
  db: D1Database,
  input: WorkClassificationInput,
): Promise<D1PreparedStatement> {
  const state = await catalogueSource(db);
  if (input.workType === 'client') await assertCurrentXpmSelection(db, input);
  return db
    .prepare(
      `INSERT INTO xpm_transaction_guard(id,asserted)
    VALUES(1,CASE WHEN EXISTS(SELECT 1 FROM xpm_catalogue_control
      WHERE id=1 AND source=? AND generation=? AND local_revision=?
        AND tenant_id IS ? AND active_run_id IS ?) THEN 1 ELSE 0 END)
    ON CONFLICT(id) DO UPDATE SET asserted=excluded.asserted`,
    )
    .bind(
      state.source,
      state.generation,
      state.local_revision,
      state.tenant_id,
      state.active_run_id,
    );
}

export function catalogueClassificationError(error: unknown): never {
  if (error instanceof Error && error.message.includes('asserted'))
    throw new XpmProblem(
      'CATALOGUE_CHANGED',
      'The catalogue changed while saving. Refresh the client and job choices.',
      409,
    );
  throw error;
}

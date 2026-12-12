import { XpmReadProblem } from '../xpm-read/types';
import type { CatalogueControl } from './runtime-types';

export async function catalogueSource(db: D1Database): Promise<CatalogueControl> {
  const state = await db
    .prepare('SELECT * FROM xpm_catalogue_control WHERE id=1')
    .first<CatalogueControl>()
    .catch(() => null);
  if (!state)
    throw new XpmReadProblem('CATALOGUE_STATE', 'Catalogue source control is unavailable.', 503);
  return state;
}

/** Friendly pre-fetch guard; migration 0014 also blocks legacy beginSync and catalogue writes. */
export async function requireLegacyCatalogueSource(db: D1Database): Promise<void> {
  if ((await catalogueSource(db)).source !== 'legacy')
    throw new XpmReadProblem(
      'CATALOGUE_SOURCE_LOCKED',
      'XPM manages the catalogue. Legacy catalogue imports are disabled.',
      409,
    );
}

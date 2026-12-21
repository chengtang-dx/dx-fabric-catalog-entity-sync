// Maps a membership query row into a DX catalog entity payload.
//
// The SQL result set has two columns: `identifier` (required, unique) and `name`. Any other column is ignored.
// Every entity gets the `managed_by` marker; only entities carrying it are ever deleted by the sync.

export const MANAGED_BY_PROPERTY = "managed_by";
export const MANAGED_BY_VALUE = "dx-fabric-catalog-entity-sync";

export function rowToEntity(row, { type }) {
  const identifier = row.identifier;
  if (identifier === undefined || identifier === null || identifier === "") {
    throw new Error(`row is missing "identifier": ${JSON.stringify(row)}`);
  }
  const entity = { identifier: String(identifier), type, properties: { [MANAGED_BY_PROPERTY]: MANAGED_BY_VALUE } };
  if (row.name !== undefined && row.name !== null) entity.name = String(row.name);
  return entity;
}

/** True if the catalog entity was written by this sync. */
export function isManaged(entity) {
  return entity?.properties?.[MANAGED_BY_PROPERTY] === MANAGED_BY_VALUE;
}

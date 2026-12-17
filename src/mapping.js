// Maps a Data Cloud query row into a DX catalog entity payload.
//
// Convention for the SQL result set:
//   identifier          (required)  unique slug for the entity
//   name                (optional)  display name
//   description         (optional)
//   owner_team_ids      (optional)  comma-separated DX team IDs
//   owner_user_emails   (optional)  comma-separated emails of DX users
//   <anything else>                 becomes a property keyed by the column name
//
// Columns prefixed with "_" are ignored (handy for debugging columns in the SQL).

// Properties the sync owns on every entity it writes. They must exist on the entity type.
export const MANAGED_BY_PROPERTY = "managed_by";
export const MANAGED_BY_VALUE = "dx-fabric-catalog-entity-sync";
export const SYNC_STATUS_PROPERTY = "sync_status"; // "active" | "orphaned"
export const ORPHANED_SINCE_PROPERTY = "orphaned_since"; // YYYY-MM-DD

const RESERVED = new Set(["identifier", "name", "description", "owner_team_ids", "owner_user_emails"]);

function splitList(value) {
  if (value === null || value === undefined || value === "") return undefined;
  if (Array.isArray(value)) return value.map(String);
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeProperty(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null; // null clears the property in DX
  return value;
}

export function rowToEntity(row, { type }) {
  const identifier = row.identifier;
  if (identifier === undefined || identifier === null || identifier === "") {
    throw new Error(`row is missing "identifier": ${JSON.stringify(row)}`);
  }

  const properties = {};
  for (const [column, value] of Object.entries(row)) {
    if (RESERVED.has(column) || column.startsWith("_")) continue;
    const normalized = normalizeProperty(value);
    if (normalized !== undefined) properties[column] = normalized;
  }

  // Sync-owned properties. A row that comes back after being orphaned is re-activated.
  properties[MANAGED_BY_PROPERTY] = MANAGED_BY_VALUE;
  properties[SYNC_STATUS_PROPERTY] = "active";
  properties[ORPHANED_SINCE_PROPERTY] = null;

  const entity = { identifier: String(identifier), type, properties };
  if (row.name !== undefined && row.name !== null) entity.name = String(row.name);
  if (row.description !== undefined && row.description !== null) entity.description = String(row.description);

  const teamIds = splitList(row.owner_team_ids);
  if (teamIds) entity.owner_team_ids = teamIds;
  const emails = splitList(row.owner_user_emails);
  if (emails) entity.owner_user_emails = emails;

  return entity;
}

/** True if the catalog entity was written by this sync. */
export function isManaged(entity) {
  return entity?.properties?.[MANAGED_BY_PROPERTY] === MANAGED_BY_VALUE;
}

/**
 * Identifiers are "<jira_issues.id>_<source_id>_<jira_instance_id>" (see sql/ideas.sql).
 * Returns the DX jira_issues.id, or null if the identifier doesn't follow that format.
 */
export function issueIdFromIdentifier(identifier) {
  const m = /^(\d+)_\d+_\d+$/.exec(String(identifier));
  return m ? m[1] : null;
}

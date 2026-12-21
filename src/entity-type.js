// Entity type handling: the spec in specs/<type>.json is the source of truth for the properties it defines.
//
//   - Spec properties are enforced on every run: created if missing, and their name, description, visibility
//     and definition reset if someone changed them in DX.
//   - Properties that exist in DX but not in the spec are kept exactly as they are. Someone added them on
//     purpose. (This also means removing a property from the spec does not delete it in DX; delete it by hand.)
//   - Entity types that have no spec in the repo are never touched.
//
// Every spec gets the built-in `managed_by` property: the sync writes it on each entity it creates and only
// deletes entities that carry it.

export const MANAGED_BY_SPEC = {
  identifier: "managed_by",
  name: "Managed by",
  description: "Set by the catalog entity sync; do not edit",
  visibility: "hidden",
  type: "text",
};

// ---------- build (spec -> API payload) ----------

export function buildProperties(spec) {
  const issueIdSql = spec.issue_id_sql ?? "split_part(identifier, '_', 1)::bigint";
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const idsCte = `WITH ids AS (
  SELECT identifier, ${issueIdSql} AS issue_id
  FROM unnest(ARRAY[$entity_identifiers]) AS identifier
)`;
  const fieldSql = (agg, names) => `${idsCte}
SELECT ids.identifier AS entity_identifier,
       ${agg} AS output
FROM ids
LEFT JOIN jira_issue_custom_field_values v ON v.issue_id = ids.issue_id
  AND v.custom_field_id IN (SELECT id FROM jira_custom_fields WHERE name IN (${names.map(quote).join(", ")}))
GROUP BY ids.identifier`;
  const issueSql = (expr, join = "") => `${idsCte}
SELECT ids.identifier AS entity_identifier,
       ${expr} AS output
FROM ids
LEFT JOIN jira_issues i ON i.id = ids.issue_id${join ? `\n${join}` : ""}`;

  const SOURCES = {
    field: (p) => [fieldSql("MAX(NULLIF(v.value, ''))", p.fields), "string"],
    people: (p) => [
      fieldSql(`MAX((SELECT string_agg(m[1], ', ' ORDER BY m[1]) FROM regexp_matches(v.value, 'displayName: "([^"]+)"', 'g') AS m))`, p.fields),
      "string",
    ],
    checkbox: (p) => [fieldSql("MAX(CASE v.value WHEN '1.0' THEN 'true' WHEN '0.0' THEN 'false' END)", p.fields), "string"],
    number: (p) => [fieldSql(`MAX(CASE WHEN v.value ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN v.value::numeric END)`, p.fields), "number"],
    date: (p) => [
      fieldSql(
        `MAX(CASE WHEN v.value ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(v.value FROM '^\\d{4}-\\d{2}-\\d{2}') ELSE substring(v.value FROM '"start":"([0-9-]+)"') END)`,
        p.fields,
      ),
      "string",
    ],
    status: () => [issueSql("s.name", "LEFT JOIN jira_statuses s ON s.id = i.status_id"), "string"],
    assignee: () => [issueSql("u.name", "LEFT JOIN jira_users u ON u.id = i.user_id"), "string"],
    summary: () => [issueSql("i.summary"), "string"],
    key: () => [issueSql("i.key"), "string"],
    created_at: () => [issueSql("i.created_at::date::text"), "string"],
    updated_at: () => [issueSql("i.updated_at::date::text"), "string"],
    source_url: () => [issueSql("i.source_url"), "string"],
    project_name: () => [issueSql("p.name", "LEFT JOIN jira_projects p ON p.id = i.project_id"), "string"],
    project_key: () => [issueSql("p.key", "LEFT JOIN jira_projects p ON p.id = i.project_id"), "string"],
    issue_link_count: () => [
      `${idsCte}
SELECT ids.identifier AS entity_identifier,
       COUNT(l.id) AS output
FROM ids
LEFT JOIN jira_issue_links l ON l.issue_id = ids.issue_id
GROUP BY ids.identifier`,
      "number",
    ],
    sql: (p) => [p.sql, p.output_type ?? "string"],
  };

  const specProps = spec.properties.some((p) => p.identifier === MANAGED_BY_SPEC.identifier) ? spec.properties : [...spec.properties, MANAGED_BY_SPEC];

  return specProps.map((p) => {
    const base = {
      identifier: p.identifier,
      name: p.name ?? p.identifier,
      description: p.description ?? null,
      visibility: p.visibility ?? "visible",
    };
    if (p.source) {
      const build = SOURCES[p.source];
      if (!build) throw new Error(`${p.identifier}: unknown source "${p.source}"`);
      if (["field", "people", "checkbox", "number", "date"].includes(p.source) && !p.fields?.length) {
        throw new Error(`${p.identifier}: source "${p.source}" needs "fields": ["Jira field name", ...]`);
      }
      const [sql, output_type] = build(p);
      return { ...base, type: "computed", definition: { sql, output_type: p.output_type ?? output_type } };
    }
    if (!p.type) throw new Error(`${p.identifier}: needs either "source" or "type"`);
    return { ...base, type: p.type, definition: p.definition ?? {} };
  });
}

export function build(spec) {
  const entityType = { identifier: spec.identifier, name: spec.name, properties: buildProperties(spec), aliases: spec.aliases ?? {} };
  if (spec.icon) entityType.icon = spec.icon;
  if (spec.description) entityType.description = spec.description;
  return entityType;
}

// ---------- reconcile (spec -> DX) ----------

const stable = (v) => JSON.stringify(v, Object.keys(v ?? {}).sort());
/** The fields of a property that we compare and send. Live properties carry extra read-only fields (ordering, is_required). */
const norm = (p) => ({
  identifier: p.identifier,
  name: p.name ?? p.identifier,
  description: p.description ?? null,
  visibility: p.visibility ?? "visible",
  type: p.type,
  definition: p.definition ?? {},
});
const sameProperty = (a, b) => stable(norm(a)) === stable(norm(b));

export async function fetchLive(client, identifier) {
  try {
    const r = await client.request("GET", "catalog.entityTypes.info", { query: { identifier } });
    return r.entity_type ?? r;
  } catch (e) {
    if (e.status === 404 || /not_found|invalid_entity_type/i.test(String(e.message))) return null;
    throw e;
  }
}

/**
 * Work out what the entity type should look like: spec properties (in spec order, spec definitions) followed by
 * the properties DX has that the spec does not know, untouched and in their existing order. Pure.
 */
export function reconcile(built, live) {
  const liveById = new Map(live.properties.map((p) => [p.identifier, p]));
  const specIds = new Set(built.properties.map((p) => p.identifier));
  const changes = { create: [], reset: [], keep: [], extra: [], typeConflict: [], typeFields: [] };

  const properties = [];
  for (const p of built.properties) {
    const l = liveById.get(p.identifier);
    if (!l) changes.create.push(p.identifier);
    else if (l.type !== p.type) changes.typeConflict.push(`${p.identifier} (DX ${l.type}, spec ${p.type})`);
    else if (!sameProperty(l, p)) changes.reset.push(p.identifier);
    else changes.keep.push(p.identifier);
    properties.push(norm(p));
  }
  for (const l of [...live.properties].sort((a, b) => a.ordering - b.ordering)) {
    if (specIds.has(l.identifier)) continue;
    changes.extra.push(l.identifier);
    properties.push(norm(l));
  }
  properties.forEach((p, i) => (p.ordering = i));

  const payload = { identifier: built.identifier, properties, aliases: built.aliases };
  for (const f of ["name", "description", "icon"]) {
    if (built[f] !== undefined && built[f] !== (live[f] ?? undefined)) {
      payload[f] = built[f];
      changes.typeFields.push(f);
    }
  }
  if (stable(built.aliases) !== stable(live.aliases ?? {})) changes.typeFields.push("aliases");

  const liveOrder = [...live.properties].sort((a, b) => a.ordering - b.ordering).map((p) => p.identifier);
  const orderChanged = stable(liveOrder) !== stable(properties.map((p) => p.identifier));
  const needsUpdate = changes.create.length > 0 || changes.reset.length > 0 || changes.typeFields.length > 0 || orderChanged;
  return { payload, changes, orderChanged, needsUpdate };
}

/**
 * Create the entity type if it does not exist, otherwise bring it in line with the spec (see the rules at the top
 * of this file). Only calls the API when something differs. Returns the live identifier.
 */
export async function ensureEntityType(client, { spec, dryRun, log }) {
  const built = build(spec);
  const tag = dryRun ? "[dry-run]" : "[apply]";
  const live = await fetchLive(client, built.identifier);

  if (!live) {
    log.info(`${tag} entity type "${built.identifier}" does not exist; creating it with ${built.properties.length} properties`);
    if (!dryRun) await client.request("POST", "catalog.entityTypes.create", { body: built });
    return built.identifier;
  }

  const { payload, changes, orderChanged, needsUpdate } = reconcile(built, live);
  if (changes.typeConflict.length) {
    throw new Error(
      `entity type "${built.identifier}": DX cannot change a property's type in place: ${changes.typeConflict.join(", ")}. ` +
        `Delete the property in DX (or rename it in the spec) and run again.`,
    );
  }
  const summary = `${changes.create.length} create, ${changes.reset.length} reset, ${changes.keep.length} unchanged, ${changes.extra.length} not in spec (kept)`;
  if (!needsUpdate) {
    log.info(`entity type "${built.identifier}" matches the spec (${summary})`);
    return built.identifier;
  }
  log.info(`${tag} entity type "${built.identifier}" differs from the spec (${summary}${orderChanged ? ", order" : ""}${changes.typeFields.length ? `, ${changes.typeFields.join("/")}` : ""})`);
  for (const id of changes.create) log.info(`${tag}   + create ${id}`);
  for (const id of changes.reset) log.info(`${tag}   ~ reset ${id} to the spec`);
  for (const id of changes.extra) log.info(`${tag}   = keep ${id} (added in DX, not in the spec)`);
  if (!dryRun) await client.request("POST", "catalog.entityTypes.update", { body: payload });
  return built.identifier;
}

// Entity type handling shared by the sync (src/index.js) and the manual tool (scripts/entity-type.mjs).
//
// Ownership model (see README "Entity type ownership"):
//   sync-owned  properties whose VALUES the sync writes on every run: the built-ins managed_by / sync_status /
//               orphaned_since, plus any spec property with a plain "type" and no "source" (e.g. jira_url).
//               The sync depends on them, so a deletion in DX is an error and they are recreated on the next run.
//   code-owned  computed properties the spec defines with a "source". The repo creates them; after that a catalog
//               admin may rename, reorder, hide, edit the SQL or delete them in DX and the sync respects it.
//               The spec is NOT rewritten to follow: it stays the record of what the repo defined, and every run
//               logs the difference ("drift") so a code change can be made deliberately.
//   ui-owned    properties added in DX that the spec does not know. Never touched; the sync never writes values
//               for them (entity upserts merge, so hand-entered values survive).
//
// Internal ids: the Web API does not expose ids, but Data Cloud does (dx_catalog_entity_types.id,
// dx_catalog_properties.id). The lock file records them so that
//   - a property deleted and recreated under the same identifier is recognised as "not the original", and
//   - the entity type is found again if its identifier is renamed in DX.
// Data Cloud trails the API by minutes, so a just-created property may show "not in Data Cloud yet".

import fs from "node:fs";

export const PRESENTATION = ["name", "description", "visibility"];

// Always required, with or without a spec. Values are what the sync writes (see mapping.js).
export const BUILTIN_SYNC_PROPERTIES = [
  {
    identifier: "sync_status",
    name: "Sync status",
    description: "active = returned by the sync query; orphaned = no longer returned (candidate for manual cleanup)",
    type: "select",
    definition: { options: [{ value: "active", color: "#4ade80" }, { value: "orphaned", color: "#fb923c" }] },
  },
  { identifier: "managed_by", name: "Managed by", description: "Set by the catalog entity sync; do not edit", visibility: "hidden", type: "text", definition: {} },
  { identifier: "orphaned_since", name: "Orphaned since", description: "Date the sync first stopped seeing this idea", visibility: "hidden", type: "date", definition: {} },
];

export const isSyncOwned = (specProp) => !specProp.source;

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

  return spec.properties.map((p, ordering) => {
    const base = {
      identifier: p.identifier,
      name: p.name ?? p.identifier,
      description: p.description ?? null,
      visibility: p.visibility ?? "visible",
      ordering,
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
  // Only sent when the spec sets them, so values edited in the DX UI survive updates.
  if (spec.icon) entityType.icon = spec.icon;
  if (spec.description) entityType.description = spec.description;
  return entityType;
}

/** The full set of properties the sync requires: built-ins plus the spec's sync-owned ones (spec wins on overlap). */
export function requiredProperties(spec) {
  const fromSpec = spec ? buildProperties(spec).filter((p, i) => isSyncOwned(spec.properties[i])) : [];
  const ids = new Set(fromSpec.map((p) => p.identifier));
  return [...fromSpec, ...BUILTIN_SYNC_PROPERTIES.filter((p) => !ids.has(p.identifier)).map((p) => ({ visibility: "visible", description: null, ...p }))];
}

// ---------- lock ----------

export const lockPathFor = (specPath) => specPath.replace(/\.json$/, "") + ".lock.json";
export const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
export const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
export const readLock = (specPath) => (fs.existsSync(lockPathFor(specPath)) ? readJson(lockPathFor(specPath)) : null);

export const stable = (v) => JSON.stringify(v, Object.keys(v ?? {}).sort());
export const sameDefinition = (a, b) => stable(a ?? {}) === stable(b ?? {});

/**
 * The lock records the SPEC side of the last apply (the base of the three-way merge: lock = spec at apply time,
 * spec = ours, live = theirs) plus Data Cloud internal ids of what was live afterwards.
 */
export function makeLock({ spec, built, dc, previous }) {
  const props = {};
  for (const p of built.properties) {
    const d = dc?.properties?.[p.identifier];
    const prev = previous?.properties?.[p.identifier];
    props[p.identifier] = {
      owner: isSyncOwned(spec.properties.find((s) => s.identifier === p.identifier)) ? "sync" : "code",
      type: p.type,
      name: p.name,
      description: p.description ?? null,
      visibility: p.visibility ?? "visible",
      definition: p.definition ?? {},
      dc_id: d?.id ?? prev?.dc_id ?? null,
      dc_created_at: d?.created_at ?? prev?.dc_created_at ?? null,
    };
  }
  return {
    entity_type: spec.identifier,
    dc_type_id: dc?.type?.id ?? previous?.dc_type_id ?? null,
    dc_public_id: dc?.type?.public_id ?? previous?.dc_public_id ?? null,
    applied_at: new Date().toISOString(),
    name: spec.name ?? null,
    description: spec.description ?? null,
    icon: spec.icon ?? null,
    aliases: spec.aliases ?? {},
    order: built.properties.map((p) => p.identifier),
    properties: props,
  };
}

// ---------- API helpers ----------

export async function fetchLive(client, identifier) {
  try {
    const r = await client.request("GET", "catalog.entityTypes.info", { query: { identifier } });
    return r.entity_type ?? r;
  } catch (e) {
    if (e.status === 404 || /not_found|invalid_entity_type/i.test(String(e.message))) return null;
    throw e;
  }
}

/** Strip read-only fields so a live property can be sent back in entityTypes.update unchanged. */
export const sendable = ({ ordering, is_required, ...rest }) => rest;

/**
 * Data Cloud internal ids for an entity type (by identifier, or by id when the identifier may have changed).
 * Returns null when Data Cloud has no row yet or the query fails (callers degrade to identifier-only checks).
 */
export async function fetchDataCloudIds(client, { identifier, id, log }) {
  const where = id ? `t.id = ${Number(id)}` : `t.identifier = '${String(identifier).replace(/'/g, "''")}'`;
  const sql = `SELECT t.id AS type_id, t.public_id, t.identifier AS type_identifier,
       p.id AS property_id, p.identifier AS property_identifier, p.property_type, p.row_created_at
FROM dx_catalog_entity_types t
LEFT JOIN dx_catalog_properties p ON p.entity_type_id = t.id
WHERE ${where}`;
  let rows;
  try {
    rows = await client.queryObjects(sql);
  } catch (e) {
    log?.warn(`[entity-type] Data Cloud id lookup failed (${e.message}); continuing without internal ids`);
    return null;
  }
  if (!rows.length) return null;
  const out = { type: { id: rows[0].type_id, public_id: rows[0].public_id, identifier: rows[0].type_identifier }, properties: {} };
  for (const r of rows) {
    if (!r.property_identifier) continue;
    out.properties[r.property_identifier] = { id: r.property_id, type: r.property_type, created_at: r.row_created_at };
  }
  return out;
}

/**
 * Find the entity type by identifier; if it is gone, fall back to the internal id recorded in the lock so a
 * rename in DX is followed. Returns { live, identifier, renamedFrom } or { live: null }.
 */
export async function resolveType(client, { identifier, lock, log }) {
  const live = await fetchLive(client, identifier);
  if (live) return { live, identifier, renamedFrom: null };
  if (!lock?.dc_type_id) return { live: null, identifier, renamedFrom: null };
  const dc = await fetchDataCloudIds(client, { id: lock.dc_type_id, log });
  if (!dc || dc.type.identifier === identifier) return { live: null, identifier, renamedFrom: null };
  const renamed = await fetchLive(client, dc.type.identifier);
  if (!renamed) return { live: null, identifier, renamedFrom: null };
  log?.warn(`[entity-type] "${identifier}" was renamed in DX to "${dc.type.identifier}" (internal id ${lock.dc_type_id}); using the new identifier. Update DX_ENTITY_TYPE and the spec.`);
  return { live: renamed, identifier: dc.type.identifier, renamedFrom: identifier };
}

// ---------- drift report ----------

const RECREATE_MARGIN_MS = 60 * 60 * 1000; // Data Cloud row_created_at trails the API; allow an hour

/** True when Data Cloud says the live property is not the one recorded in the lock. */
export function wasRecreated(lockProp, dcProp, lockAppliedAt) {
  if (!lockProp || !dcProp) return false;
  if (lockProp.dc_id) return String(lockProp.dc_id) !== String(dcProp.id);
  // No id recorded (created before ids were tracked, or Data Cloud lagged at apply time): fall back to timing.
  if (lockAppliedAt && dcProp.created_at) {
    return new Date(dcProp.created_at + "Z").getTime() > new Date(lockAppliedAt).getTime() + RECREATE_MARGIN_MS;
  }
  return false;
}

/**
 * Compare what the repo defines (spec, rendered) with what DX has (live), using the lock to tell "deleted" from
 * "never created" and Data Cloud ids to tell "the original" from "recreated". Pure; no API calls.
 */
export function diffType({ spec, built, lock, live, dc }) {
  const liveById = new Map(live.properties.map((p) => [p.identifier, p]));
  const specById = new Map(spec.properties.map((p) => [p.identifier, p]));
  const liveOrder = [...live.properties].sort((a, b) => a.ordering - b.ordering).map((p) => p.identifier);
  const r = { type: [], properties: [], missingSync: [], liveOnly: [], orderChanged: false, liveOrder };

  for (const f of ["name", "description", "icon"]) {
    const specVal = spec[f] ?? null, liveVal = live[f] ?? null;
    if (specVal !== null && specVal !== liveVal) r.type.push({ field: f, spec: specVal, live: liveVal });
  }

  for (const p of built.properties) {
    const s = specById.get(p.identifier);
    const owner = isSyncOwned(s) ? "sync" : "code";
    const l = liveById.get(p.identifier);
    const k = lock?.properties?.[p.identifier];
    const d = dc?.properties?.[p.identifier];
    const entry = { identifier: p.identifier, owner, status: "ok", notes: [] };
    r.properties.push(entry);

    if (!l) {
      if (owner === "sync") { entry.status = "missing"; r.missingSync.push(p); }
      else entry.status = k ? "deleted" : "never-created";
      continue;
    }
    if (owner === "code" && wasRecreated(k, d, lock?.applied_at)) {
      entry.status = "recreated";
      entry.notes.push(`internal id ${d.id}${k.dc_id ? ` (was ${k.dc_id})` : ` created ${d.created_at}`}`);
      continue;
    }
    if (l.type !== p.type) {
      entry.status = "type-conflict";
      entry.notes.push(`live ${l.type}, spec ${p.type}`);
      continue;
    }
    if (!sameDefinition(l.definition, p.definition)) {
      entry.status = "definition-drift";
      if (p.type === "computed") {
        if ((l.definition?.sql ?? "") !== (p.definition?.sql ?? "")) entry.notes.push("sql edited in DX");
        if ((l.definition?.output_type ?? "") !== (p.definition?.output_type ?? "")) entry.notes.push(`output_type ${p.definition?.output_type} -> ${l.definition?.output_type}`);
        entry.liveSql = l.definition?.sql;
        entry.specSql = p.definition?.sql;
      } else entry.notes.push(`definition ${stable(p.definition)} -> ${stable(l.definition)}`);
    }
    for (const f of PRESENTATION) {
      const specVal = p[f] ?? (f === "visibility" ? "visible" : null), liveVal = l[f] ?? (f === "visibility" ? "visible" : null);
      if (specVal !== liveVal) {
        if (entry.status === "ok") entry.status = "presentation-drift";
        entry.notes.push(`${f} ${JSON.stringify(specVal)} -> ${JSON.stringify(liveVal)}`);
      }
    }
    if (dc && !d) entry.notes.push("not in Data Cloud yet");
  }

  for (const l of live.properties) if (!specById.has(l.identifier)) r.liveOnly.push({ identifier: l.identifier, type: l.type, name: l.name });

  const specOrder = built.properties.map((p) => p.identifier).filter((id) => liveById.has(id));
  r.orderChanged = JSON.stringify(specOrder) !== JSON.stringify(liveOrder.filter((id) => specById.has(id)));
  return r;
}

const STATUS_LABEL = {
  ok: "ok",
  missing: "DELETED IN DX - sync-owned, recreating",
  deleted: "deleted in DX (respected; not recreated)",
  "never-created": "in spec, never created (run apply)",
  recreated: "recreated in DX under the same identifier (now treated as UI-owned)",
  "type-conflict": "type differs (left unchanged)",
  "definition-drift": "definition edited in DX (respected)",
  "presentation-drift": "renamed / described / hidden in DX (respected)",
};

/** Human-readable lines (stderr) and a Markdown block (GitHub step summary) for a diff. */
export function formatDiff(r, { identifier }) {
  const changed = r.properties.filter((p) => p.status !== "ok");
  const lines = [];
  const md = [];
  const head = `Entity type "${identifier}": ${r.properties.length} spec properties, ${changed.length} differ from the spec, ${r.liveOnly.length} added in DX, ${r.missingSync.length} sync-owned missing`;
  lines.push(head);
  md.push(`### Entity type drift: \`${identifier}\``, "", head, "");
  for (const t of r.type) {
    lines.push(`  ~ type ${t.field}: spec ${JSON.stringify(t.spec)} -> DX ${JSON.stringify(t.live)} (respected)`);
    md.push(`- type **${t.field}** differs from the spec (DX value kept)`);
  }
  if (r.orderChanged) {
    lines.push(`  ~ column order differs from the spec (respected): ${r.liveOrder.join(", ")}`);
    md.push(`- column order differs from the spec (DX order kept)`);
  }
  if (changed.length || r.liveOnly.length) md.push("", "| property | owner | status | notes |", "|---|---|---|---|");
  const sqlBlocks = [];
  for (const p of changed) {
    lines.push(`  ${p.status === "missing" ? "!" : "~"} ${p.identifier} [${p.owner}]: ${STATUS_LABEL[p.status]}${p.notes.length ? ` (${p.notes.join("; ")})` : ""}`);
    md.push(`| \`${p.identifier}\` | ${p.owner} | ${STATUS_LABEL[p.status]} | ${p.notes.join("; ").replace(/\|/g, "\\|")} |`);
    if (p.liveSql !== undefined && p.liveSql !== p.specSql) {
      sqlBlocks.push("", `<details><summary>SQL for \`${p.identifier}\` (spec, then DX)</summary>`, "", "```sql", p.specSql ?? "", "```", "", "```sql", p.liveSql ?? "", "```", "</details>");
    }
  }
  for (const l of r.liveOnly) {
    lines.push(`  = ${l.identifier} [ui]: added in DX (${l.type}); untouched, no values written by the sync`);
    md.push(`| \`${l.identifier}\` | ui | added in DX (${l.type}); untouched | |`);
  }
  md.push(...sqlBlocks);
  if (!changed.length && !r.liveOnly.length && !r.type.length && !r.orderChanged) {
    lines.push("  no drift");
    md.push("No drift.");
  }
  return { lines, markdown: md.join("\n") + "\n" };
}

// ---------- repair (sync-owned only) ----------

/**
 * Recreate sync-owned properties that were deleted in DX. Everything else on the live type is sent back
 * exactly as fetched. Returns the updated live type (or the input when nothing was missing / dry run).
 */
export async function ensureSyncOwned(client, { live, required, log, dryRun }) {
  const liveById = new Map(live.properties.map((p) => [p.identifier, p]));
  const missing = required.filter((p) => !liveById.has(p.identifier));
  const wrongType = required.filter((p) => liveById.has(p.identifier) && liveById.get(p.identifier).type !== p.type);
  if (wrongType.length) {
    throw new Error(
      `sync-owned propert${wrongType.length === 1 ? "y" : "ies"} with the wrong type in DX: ` +
        wrongType.map((p) => `${p.identifier} (live ${liveById.get(p.identifier).type}, expected ${p.type})`).join(", ") +
        `; the sync cannot write to them. Delete or rename them in DX so they can be recreated.`,
    );
  }
  if (!missing.length) return live;
  for (const p of missing) {
    log.error(`[entity-type] sync-owned property "${p.identifier}" was deleted in DX; ${dryRun ? "would recreate" : "recreating"} it. Values on existing entities are gone until the next sync writes them.`);
  }
  if (dryRun) return live;
  const properties = [...live.properties.map(sendable), ...missing.map(({ identifier, name, description, visibility, type, definition }) => ({ identifier, name, description, visibility, type, definition }))];
  const r = await client.request("POST", "catalog.entityTypes.update", { body: { identifier: live.identifier, properties, aliases: live.aliases ?? {} } });
  return r.entity_type ?? (await fetchLive(client, live.identifier));
}

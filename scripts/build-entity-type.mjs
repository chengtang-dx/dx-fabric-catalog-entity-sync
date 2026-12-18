#!/usr/bin/env node
// Builds a DX entity type definition (JSON) from a small spec, turning Jira fields into
// computed properties that DX recomputes hourly from Data Cloud. The sync job then only
// has to manage entity membership (identifier, name, description, link); values stay in sync
// on their own and cannot be edited in the UI.
//
// Usage:
//   node scripts/build-entity-type.mjs specs/my-ideas.json > my-ideas.entity-type.json
//   dx catalog entityTypes create --from-file my-ideas.entity-type.json      (first time)
//   dx catalog entityTypes update <identifier> --from-file my-ideas.entity-type.json
//
// Spec format: see specs/example-jira-ideas.json. Each property either has
//   "source": one of the computed sources below (becomes a computed property), or
//   "type":   a regular DX property type (passed through; set by the sync or by hand).
//
// Computed sources (all join from the entity identifier to jira_issues.id via issue_id_sql):
//   field       MAX custom field value, matched by Jira field NAME(s)          -> string
//   people      every displayName in a user-picker field, comma-joined         -> string
//   checkbox    Jira checkbox stored as 0.0 / 1.0                              -> "true"/"false"
//   number      numeric custom field                                           -> number
//   date        date or date-range custom field ({"start":..}) -> YYYY-MM-DD   -> string
//   status, assignee, summary, key, created_at, updated_at, source_url         -> string
//   issue_link_count                                                           -> number
//   sql         your own batch SQL ($entity_identifiers, entity_identifier/output columns)

import fs from "node:fs";

const specPath = process.argv[2];
if (!specPath) {
  console.error("usage: node scripts/build-entity-type.mjs <spec.json> [out.json]");
  process.exit(2);
}
const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
const issueIdSql = spec.issue_id_sql ?? "split_part(identifier, '_', 1)::bigint";

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const idsCte = `WITH ids AS (
  SELECT identifier, ${issueIdSql} AS issue_id
  FROM unnest(ARRAY[$entity_identifiers]) AS identifier
)`;

function fieldSql(agg, names) {
  return `${idsCte}
SELECT ids.identifier AS entity_identifier,
       ${agg} AS output
FROM ids
LEFT JOIN jira_issue_custom_field_values v ON v.issue_id = ids.issue_id
  AND v.custom_field_id IN (SELECT id FROM jira_custom_fields WHERE name IN (${names.map(quote).join(", ")}))
GROUP BY ids.identifier`;
}

function issueSql(expr, join = "") {
  return `${idsCte}
SELECT ids.identifier AS entity_identifier,
       ${expr} AS output
FROM ids
LEFT JOIN jira_issues i ON i.id = ids.issue_id${join ? `\n${join}` : ""}`;
}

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

const properties = spec.properties.map((p, ordering) => {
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
    if (["field", "people", "checkbox", "number", "date"].includes(p.source) && !(p.fields?.length)) {
      throw new Error(`${p.identifier}: source "${p.source}" needs "fields": ["Jira field name", ...]`);
    }
    const [sql, output_type] = build(p);
    return { ...base, type: "computed", definition: { sql, output_type: p.output_type ?? output_type } };
  }
  if (!p.type) throw new Error(`${p.identifier}: needs either "source" or "type"`);
  return { ...base, type: p.type, definition: p.definition ?? {} };
});

const entityType = {
  identifier: spec.identifier,
  name: spec.name,
  properties,
  aliases: spec.aliases ?? {},
};
// Only send icon/description when the spec sets them, so values edited in the DX UI survive updates.
if (spec.icon) entityType.icon = spec.icon;
if (spec.description) entityType.description = spec.description;

const out = JSON.stringify(entityType, null, 2) + "\n";
if (process.argv[3]) fs.writeFileSync(process.argv[3], out);
else process.stdout.write(out);
console.error(`${properties.length} properties (${properties.filter((p) => p.type === "computed").length} computed)`);

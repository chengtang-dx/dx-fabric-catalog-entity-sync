#!/usr/bin/env node
// Manage a DX entity type from a small spec, with the field values as computed properties that DX
// recomputes hourly from Data Cloud. The sync job then only manages entity membership.
//
//   node scripts/entity-type.mjs build <spec.json> [out.json]   render the full definition (no API calls)
//   node scripts/entity-type.mjs pull  <spec.json>              fetch the live type and reconcile the spec to it
//   node scripts/entity-type.mjs apply <spec.json> [--dry-run] [--allow-delete]
//                                                               fetch the live type, merge, then update (or create)
//
// Needs DX_API_TOKEN (and DX_API_BASE_URL if not api.getdx.com) for pull/apply.
//
// Who owns what:
//   spec  -> which properties exist, their type, and their definition (computed SQL, select options, ...)
//   DX UI -> presentation: property names, descriptions, visibility, column order, the type's icon/description
// `apply` always fetches first. Presentation edited in the UI is kept unless the same field was changed in the
// spec since the last apply. A property deleted in the UI is not recreated (it is reported; `pull` removes it from
// the spec). A property removed from the spec is only deleted live with --allow-delete.
// The lock file next to the spec (<spec>.lock.json) records what was last applied; that is how "new in the spec"
// is told apart from "deleted in the UI". Keep it with the spec.
//
// Spec format: see specs/example-jira-ideas.json. Each property has either
//   "source": one of the computed sources below (becomes a computed property), or
//   "type":   a regular DX property type (passed through; set by the sync or by hand).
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
import path from "node:path";
import { DxClient, stderrLogger } from "../src/dx-client.js";

const PRESENTATION = ["name", "description", "visibility"];

// ---------- build ----------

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

// ---------- lock ----------

const lockPath = (specPath) => specPath.replace(/\.json$/, "") + ".lock.json";
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");

function snapshot(entityType) {
  const props = {};
  for (const p of entityType.properties) {
    props[p.identifier] = { type: p.type, name: p.name, description: p.description ?? null, visibility: p.visibility ?? "visible" };
  }
  return {
    entity_type: entityType.identifier,
    applied_at: new Date().toISOString(),
    name: entityType.name,
    description: entityType.description ?? null,
    icon: entityType.icon ?? null,
    order: [...entityType.properties].sort((a, b) => a.ordering - b.ordering).map((p) => p.identifier),
    properties: props,
  };
}

// ---------- API ----------

function client() {
  const token = process.env.DX_API_TOKEN;
  if (!token) throw new Error("DX_API_TOKEN is not set");
  return new DxClient({ token, baseUrl: process.env.DX_API_BASE_URL ?? "https://api.getdx.com", log: stderrLogger });
}

async function fetchLive(c, identifier) {
  try {
    const r = await c.request("GET", "catalog.entityTypes.info", { query: { identifier } });
    return r.entity_type ?? r;
  } catch (e) {
    if (/not_found|invalid_entity_type|404/i.test(String(e.message))) return null;
    throw e;
  }
}

// ---------- pull ----------

function propertyToSpecEntry(live, existing) {
  const entry = { identifier: live.identifier, name: live.name };
  if (live.description) entry.description = live.description;
  if (live.visibility && live.visibility !== "visible") entry.visibility = live.visibility;
  if (existing?.source) {
    // keep the spec's computed source; only presentation comes from DX
    for (const k of Object.keys(existing)) if (!PRESENTATION.includes(k) && k !== "identifier") entry[k] = existing[k];
    return entry;
  }
  if (live.type === "computed") {
    entry.source = "sql";
    entry.sql = live.definition?.sql;
    entry.output_type = live.definition?.output_type;
    return entry;
  }
  entry.type = live.type;
  if (live.definition && Object.keys(live.definition).length) entry.definition = live.definition;
  return entry;
}

async function pull(specPath) {
  const spec = readJson(specPath);
  const live = await fetchLive(client(), spec.identifier);
  if (!live) throw new Error(`entity type "${spec.identifier}" does not exist in DX; run apply to create it`);
  const specById = new Map(spec.properties.map((p) => [p.identifier, p]));
  const liveSorted = [...live.properties].sort((a, b) => a.ordering - b.ordering);

  const next = [];
  for (const l of liveSorted) {
    const existing = specById.get(l.identifier);
    next.push(propertyToSpecEntry(l, existing));
    if (!existing) console.error(`  + ${l.identifier}: exists in DX but not in the spec; added as-is`);
  }
  for (const s of spec.properties) {
    if (!live.properties.find((l) => l.identifier === s.identifier)) console.error(`  - ${s.identifier}: deleted in DX; removed from the spec`);
  }
  const out = { ...spec, name: live.name, description: live.description ?? undefined, icon: live.icon ?? undefined, properties: next, aliases: live.aliases ?? {} };
  if (!out.description) delete out.description;
  if (!out.icon) delete out.icon;
  writeJson(specPath, out);
  writeJson(lockPath(specPath), snapshot(live));
  console.error(`pulled ${live.properties.length} properties from "${spec.identifier}" into ${specPath}; lock updated`);
}

// ---------- apply ----------

async function apply(specPath, { dryRun, allowDelete }) {
  const spec = readJson(specPath);
  const built = build(spec);
  const c = client();
  const live = await fetchLive(c, spec.identifier);
  const lock = fs.existsSync(lockPath(specPath)) ? readJson(lockPath(specPath)) : null;
  const log = (s) => console.error(s);

  if (!live) {
    log(`entity type "${spec.identifier}" does not exist; creating with ${built.properties.length} properties`);
    if (dryRun) return;
    const r = await c.request("POST", "catalog.entityTypes.create", { body: built });
    writeJson(lockPath(specPath), snapshot(r.entity_type ?? built));
    log("created; lock written");
    return;
  }

  const liveById = new Map(live.properties.map((p) => [p.identifier, p]));
  const specIds = built.properties.map((p) => p.identifier);
  const report = { create: [], keep: [], specWins: [], skippedDeletedInUi: [], typeConflict: [], liveOnly: [], delete: [] };
  const merged = [];

  for (const p of built.properties) {
    const l = liveById.get(p.identifier);
    const k = lock?.properties?.[p.identifier];
    if (!l) {
      if (k) { report.skippedDeletedInUi.push(p.identifier); continue; }
      report.create.push(p.identifier);
      merged.push(p);
      continue;
    }
    if (l.type !== p.type) {
      report.typeConflict.push(`${p.identifier} (live ${l.type}, spec ${p.type})`);
      merged.push(l); // leave untouched; DX cannot change a property's type in place
      continue;
    }
    const out = { ...p };
    const changed = [];
    for (const f of PRESENTATION) {
      const specVal = p[f] ?? null, liveVal = l[f] ?? null, lockVal = k ? (k[f] ?? null) : null;
      const specEdited = k ? specVal !== lockVal : false;
      out[f] = specEdited ? specVal : liveVal;
      if (specEdited && specVal !== liveVal) changed.push(f);
    }
    if (p.type !== "computed" && !(spec.properties.find((s) => s.identifier === p.identifier)?.definition)) out.definition = l.definition ?? {};
    merged.push(out);
    (changed.length ? report.specWins : report.keep).push(changed.length ? `${p.identifier} (${changed.join(", ")})` : p.identifier);
  }
  for (const l of live.properties) {
    if (specIds.includes(l.identifier)) continue;
    if (lock?.properties?.[l.identifier]) report.delete.push(l.identifier); // we created it, spec dropped it
    else { report.liveOnly.push(l.identifier); merged.push(l); } // added by hand in DX; keep
  }

  // Ordering: the spec's order wins only if it changed since the last apply; otherwise the live order.
  const specOrderChanged = !lock || JSON.stringify(lock.order.filter((id) => specIds.includes(id))) !== JSON.stringify(specIds.filter((id) => lock.order.includes(id)));
  const liveOrder = [...live.properties].sort((a, b) => a.ordering - b.ordering).map((p) => p.identifier);
  const rank = new Map();
  const base = specOrderChanged ? specIds : liveOrder;
  base.forEach((id, i) => rank.set(id, i));
  const tail = merged.filter((p) => !rank.has(p.identifier)).map((p) => p.identifier);
  tail.forEach((id, i) => rank.set(id, base.length + i)); // new + live-only go to the end
  merged.sort((a, b) => rank.get(a.identifier) - rank.get(b.identifier));
  merged.forEach((p, i) => (p.ordering = i));

  const payload = { identifier: spec.identifier, properties: merged, aliases: built.aliases };
  for (const f of ["name", "description", "icon"]) {
    const specVal = spec[f] ?? null;
    if (specVal === null) continue;
    const lockVal = lock ? (lock[f] ?? null) : null;
    if (!lock || specVal !== lockVal) payload[f] = specVal; // spec edited since last apply
  }

  log(`Entity type "${spec.identifier}": ${report.create.length} create, ${report.keep.length} keep (live presentation), ${report.specWins.length} spec-edited, ${report.liveOnly.length} live-only kept, ${report.skippedDeletedInUi.length} deleted-in-UI skipped, ${report.delete.length} to delete${specOrderChanged ? ", order from spec" : ", order from DX"}`);
  for (const id of report.create) log(`  + create ${id}`);
  for (const s of report.specWins) log(`  ~ ${s}`);
  for (const id of report.liveOnly) log(`  = keep live-only ${id}`);
  for (const id of report.skippedDeletedInUi) log(`  ! ${id} was deleted in DX; not recreating (run pull to drop it from the spec)`);
  for (const s of report.typeConflict) log(`  ! type conflict ${s}; left unchanged (delete it in DX, then apply again)`);
  for (const id of report.delete) log(`  - ${id} removed from spec; ${allowDelete ? "WILL DELETE" : "needs --allow-delete"}`);
  for (const f of ["name", "description", "icon"]) if (payload[f] !== undefined) log(`  ~ type ${f} from spec`);

  if (report.delete.length && !allowDelete) {
    log("aborting: refusing to delete properties without --allow-delete");
    process.exitCode = 1;
    return;
  }
  if (dryRun) { log("dry run; nothing written"); return; }
  const r = await c.request("POST", "catalog.entityTypes.update", { body: payload });
  const snap = snapshot(r.entity_type ?? { ...live, ...payload });
  // Keep lock entries for properties deleted in DX but still in the spec, so the next apply
  // still knows not to recreate them (pull removes them from both spec and lock).
  for (const id of report.skippedDeletedInUi) snap.properties[id] = lock.properties[id];
  writeJson(lockPath(specPath), snap);
  log("updated; lock written");
}

// ---------- CLI ----------

const [cmd, specArg, ...rest] = process.argv.slice(2);
const usage = "usage: node scripts/entity-type.mjs build|pull|apply <spec.json> [out.json] [--dry-run] [--allow-delete]";
if (!cmd || !specArg) { console.error(usage); process.exit(2); }
const specPath = path.resolve(specArg);
try {
  if (cmd === "build") {
    const out = JSON.stringify(build(readJson(specPath)), null, 2) + "\n";
    const target = rest.find((a) => !a.startsWith("--"));
    if (target) fs.writeFileSync(target, out); else process.stdout.write(out);
  } else if (cmd === "pull") await pull(specPath);
  else if (cmd === "apply") await apply(specPath, { dryRun: rest.includes("--dry-run"), allowDelete: rest.includes("--allow-delete") });
  else { console.error(usage); process.exit(2); }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

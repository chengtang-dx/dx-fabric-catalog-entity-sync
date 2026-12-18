#!/usr/bin/env node
// Manage a DX entity type from a spec. Field values are computed properties that DX recomputes hourly from
// Data Cloud; the sync job only manages entity membership. Ownership rules: see src/entity-type.js and README.
//
//   node scripts/entity-type.mjs build <spec.json> [out.json]      render the API payload (no API calls)
//   node scripts/entity-type.mjs drift <spec.json> [--repair]      fetch and report how DX differs from the spec
//                                                                  (--repair recreates deleted sync-owned properties;
//                                                                  this is what every sync run does)
//   node scripts/entity-type.mjs pull  <spec.json>                 rewrite the spec's presentation/order to match DX
//   node scripts/entity-type.mjs apply <spec.json> [--dry-run] [--allow-delete]
//                                                                  push deliberate spec changes; everything edited in
//                                                                  DX since the last apply is kept
//
// Needs DX_API_TOKEN (and DX_API_BASE_URL if not api.getdx.com) for everything but build.
//
// Spec format: see specs/example-jira-ideas.json. Each property has either
//   "source": a computed source (becomes a computed property, code-owned), or
//   "type":   a regular DX property type (sync-owned: the sync writes its values).
// Computed sources (all join from the entity identifier to jira_issues.id via issue_id_sql):
//   field       MAX custom field value, matched by Jira field NAME(s)          -> string
//   people      every displayName in a user-picker field, comma-joined         -> string
//   checkbox    Jira checkbox stored as 0.0 / 1.0                              -> "true"/"false"
//   number      numeric custom field                                           -> number
//   date        date or date-range custom field ({"start":..}) -> YYYY-MM-DD   -> string
//   status, assignee, summary, key, created_at, updated_at, source_url         -> string
//   project_name, project_key   (from jira_projects)                           -> string
//   issue_link_count                                                           -> number
//   sql         your own batch SQL ($entity_identifiers, entity_identifier/output columns)
//
// Lock file (<spec>.lock.json): the spec as it was at the last apply/pull (the merge base) plus Data Cloud
// internal ids. Commit it with the spec.

import fs from "node:fs";
import path from "node:path";
import { DxClient, stderrLogger } from "../src/dx-client.js";
import {
  PRESENTATION, build, requiredProperties, isSyncOwned, lockPathFor, readJson, writeJson, readLock, makeLock,
  sameDefinition, stable, fetchLive, fetchDataCloudIds, resolveType, sendable, wasRecreated, diffType, formatDiff, ensureSyncOwned,
} from "../src/entity-type.js";

const log = (s) => console.error(s);

function client() {
  const token = process.env.DX_API_TOKEN;
  if (!token) throw new Error("DX_API_TOKEN is not set");
  return new DxClient({ token, baseUrl: process.env.DX_API_BASE_URL ?? "https://api.getdx.com", log: { ...stderrLogger, info() {} } });
}

async function resolveOrFail(c, spec, lock) {
  const resolved = await resolveType(c, { identifier: spec.identifier, lock, log: stderrLogger });
  if (resolved.live && resolved.renamedFrom) log(`note: the type is now "${resolved.identifier}" in DX; update "identifier" in the spec`);
  return resolved;
}

// ---------- drift ----------

async function drift(specPath, { repair }) {
  const spec = readJson(specPath);
  const built = build(spec);
  const lock = readLock(specPath);
  const c = client();
  const { live, identifier } = await resolveOrFail(c, spec, lock);
  if (!live) throw new Error(`entity type "${spec.identifier}" does not exist in DX; run apply to create it`);
  const dc = await fetchDataCloudIds(c, { identifier, log: stderrLogger });
  const report = diffType({ spec, built, lock, live, dc });
  for (const line of formatDiff(report, { identifier }).lines) log(line);
  if (repair) await ensureSyncOwned(c, { live, required: requiredProperties(spec), log: stderrLogger, dryRun: false });
  else if (report.missingSync.length) log(`run with --repair (or let the sync run) to recreate the missing sync-owned propert${report.missingSync.length === 1 ? "y" : "ies"}`);
}

// ---------- pull ----------

function propertyToSpecEntry(live, existing) {
  const entry = { identifier: live.identifier, name: live.name };
  if (live.description) entry.description = live.description;
  if (live.visibility && live.visibility !== "visible") entry.visibility = live.visibility;
  if (existing?.source) {
    // keep the spec's computed source (the record of what the repo defined); only presentation comes from DX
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
  const lock = readLock(specPath);
  const c = client();
  const { live, identifier } = await resolveOrFail(c, spec, lock);
  if (!live) throw new Error(`entity type "${spec.identifier}" does not exist in DX; run apply to create it`);
  const specById = new Map(spec.properties.map((p) => [p.identifier, p]));
  const liveSorted = [...live.properties].sort((a, b) => a.ordering - b.ordering);
  const rendered = new Map(build(spec).properties.map((p) => [p.identifier, p]));

  const next = [];
  for (const l of liveSorted) {
    const existing = specById.get(l.identifier);
    next.push(propertyToSpecEntry(l, existing));
    if (!existing) log(`  + ${l.identifier}: exists in DX but not in the spec; added as-is`);
    else if (existing.source && l.type === "computed" && !sameDefinition(l.definition, rendered.get(l.identifier).definition)) {
      log(`  ~ ${l.identifier}: SQL was edited in DX; the spec keeps its "source" (switch it to "source": "sql" by hand to adopt the DX version)`);
    }
  }
  for (const s of spec.properties) {
    if (!live.properties.find((l) => l.identifier === s.identifier)) {
      log(`  - ${s.identifier}: deleted in DX; removed from the spec${isSyncOwned(s) ? " (sync-owned: the next sync run recreates it)" : ""}`);
    }
  }
  const out = { ...spec, identifier, name: live.name, description: live.description ?? undefined, icon: live.icon ?? undefined, properties: next, aliases: live.aliases ?? {} };
  if (!out.description) delete out.description;
  if (!out.icon) delete out.icon;
  writeJson(specPath, out);
  const dc = await fetchDataCloudIds(c, { identifier, log: stderrLogger });
  writeJson(lockPathFor(specPath), makeLock({ spec: out, built: build(out), dc, previous: lock }));
  log(`pulled ${live.properties.length} properties from "${identifier}" into ${path.relative(process.cwd(), specPath)}; lock updated`);
}

// ---------- apply ----------

async function apply(specPath, { dryRun, allowDelete }) {
  const spec = readJson(specPath);
  const built = build(spec);
  const lock = readLock(specPath);
  const c = client();
  const { live, identifier } = await resolveOrFail(c, spec, lock);

  if (!live) {
    log(`entity type "${spec.identifier}" does not exist; creating with ${built.properties.length} properties`);
    if (dryRun) return;
    await c.request("POST", "catalog.entityTypes.create", { body: built });
    const dc = await fetchDataCloudIds(c, { identifier: spec.identifier, log: stderrLogger });
    writeJson(lockPathFor(specPath), makeLock({ spec, built, dc, previous: lock }));
    log("created; lock written");
    return;
  }

  const dc = await fetchDataCloudIds(c, { identifier, log: stderrLogger });
  const liveById = new Map(live.properties.map((p) => [p.identifier, p]));
  const specIds = built.properties.map((p) => p.identifier);
  const report = { create: [], recreateSync: [], keep: [], specWins: [], skippedDeleted: [], recreatedInDx: [], typeConflict: [], liveOnly: [], delete: [], overwritesUiSql: [] };
  const merged = [];

  for (const p of built.properties) {
    const s = spec.properties.find((x) => x.identifier === p.identifier);
    const owner = isSyncOwned(s) ? "sync" : "code";
    const l = liveById.get(p.identifier);
    const k = lock?.properties?.[p.identifier];
    const d = dc?.properties?.[p.identifier];

    if (!l) {
      if (owner === "sync" && k) report.recreateSync.push(p.identifier);
      else if (k) { report.skippedDeleted.push(p.identifier); continue; }
      else report.create.push(p.identifier);
      merged.push(p);
      continue;
    }
    if (owner === "code" && wasRecreated(k, d, lock?.applied_at)) {
      report.recreatedInDx.push(p.identifier);
      merged.push(sendable(l)); // not the property we created: fully UI-owned now
      continue;
    }
    if (l.type !== p.type) {
      report.typeConflict.push(`${p.identifier} (live ${l.type}, spec ${p.type})`);
      merged.push(sendable(l)); // DX cannot change a property's type in place
      continue;
    }

    // Three-way merge per field: base = lock (spec at last apply), ours = spec, theirs = live.
    const out = { identifier: p.identifier, type: p.type };
    const changed = [];
    for (const f of PRESENTATION) {
      const specVal = p[f] ?? null, liveVal = l[f] ?? null, lockVal = k ? (k[f] ?? null) : null;
      const specEdited = k ? specVal !== lockVal : false;
      out[f] = specEdited ? specVal : liveVal;
      if (specEdited && specVal !== liveVal) changed.push(f);
    }
    if (owner === "sync") {
      out.definition = p.definition; // the sync owns these outright
      if (!sameDefinition(l.definition, p.definition)) changed.push("definition");
    } else {
      const specEdited = k?.definition ? !sameDefinition(p.definition, k.definition) : false;
      out.definition = specEdited ? p.definition : l.definition;
      if (specEdited && !sameDefinition(l.definition, p.definition)) {
        changed.push("definition");
        if (k?.definition && !sameDefinition(l.definition, k.definition)) report.overwritesUiSql.push(p.identifier);
      }
    }
    merged.push(out);
    (changed.length ? report.specWins : report.keep).push(changed.length ? `${p.identifier} (${changed.join(", ")})` : p.identifier);
  }
  for (const l of live.properties) {
    if (specIds.includes(l.identifier)) continue;
    if (lock?.properties?.[l.identifier]) report.delete.push(l.identifier); // we created it, spec dropped it
    else { report.liveOnly.push(l.identifier); merged.push(sendable(l)); } // added in DX; keep
  }

  // Ordering: the spec's order wins only if it changed since the last apply; otherwise the live order.
  const specOrderChanged = !lock || JSON.stringify(lock.order.filter((id) => specIds.includes(id))) !== JSON.stringify(specIds.filter((id) => lock.order.includes(id)));
  const liveOrder = [...live.properties].sort((a, b) => a.ordering - b.ordering).map((p) => p.identifier);
  const base = specOrderChanged ? [...specIds] : [...liveOrder];
  for (const p of merged) {
    if (base.includes(p.identifier)) continue;
    // New in the spec: slot it right after its predecessor in the spec. Live-only (added in DX): keep at the end.
    const at = specIds.indexOf(p.identifier);
    const prev = at > 0 ? specIds.slice(0, at).reverse().find((id) => base.includes(id)) : undefined;
    if (at === -1) base.push(p.identifier);
    else base.splice(prev === undefined ? 0 : base.indexOf(prev) + 1, 0, p.identifier);
  }
  const rank = new Map(base.map((id, i) => [id, i]));
  merged.sort((a, b) => rank.get(a.identifier) - rank.get(b.identifier));
  merged.forEach((p, i) => (p.ordering = i));

  // Aliases follow the same rule as the other type-level fields: spec wins only if it changed since the last apply.
  const aliasesEdited = lock ? stable(spec.aliases ?? {}) !== stable(lock.aliases ?? {}) : false;
  const payload = { identifier, properties: merged, aliases: aliasesEdited ? built.aliases : (live.aliases ?? {}) };
  if (aliasesEdited && stable(live.aliases ?? {}) !== stable(built.aliases)) report.aliases = true;
  for (const f of ["name", "description", "icon"]) {
    const specVal = spec[f] ?? null;
    if (specVal === null) continue;
    const lockVal = lock ? (lock[f] ?? null) : null;
    if ((lock && specVal !== lockVal) || (live[f] ?? null) === null) payload[f] = specVal; // spec edited since last apply, or unset in DX
  }

  log(
    `Entity type "${identifier}": ${report.create.length} create, ${report.recreateSync.length} sync-owned recreate, ${report.keep.length} keep, ` +
      `${report.specWins.length} spec-edited, ${report.liveOnly.length} live-only kept, ${report.skippedDeleted.length} deleted-in-DX skipped, ` +
      `${report.recreatedInDx.length} recreated-in-DX kept, ${report.delete.length} to delete${specOrderChanged ? ", order from spec" : ", order from DX"}`,
  );
  for (const id of report.create) log(`  + create ${id}`);
  for (const id of report.recreateSync) log(`  ! ${id} is sync-owned and was deleted in DX; recreating`);
  for (const s of report.specWins) log(`  ~ ${s}`);
  for (const id of report.overwritesUiSql) log(`  ! ${id}: the spec SQL changed AND the SQL was edited in DX; the spec version will overwrite the DX edit`);
  for (const id of report.liveOnly) log(`  = keep live-only ${id}`);
  for (const id of report.recreatedInDx) log(`  = ${id} was deleted and recreated in DX (different internal id); left exactly as DX has it`);
  for (const id of report.skippedDeleted) log(`  ! ${id} was deleted in DX; not recreating (remove it from the spec, or run pull)`);
  for (const s of report.typeConflict) log(`  ! type conflict ${s}; left unchanged (delete it in DX, then apply again)`);
  for (const id of report.delete) log(`  - ${id} removed from spec; ${allowDelete ? "WILL DELETE" : "needs --allow-delete"}`);
  for (const f of ["name", "description", "icon"]) if (payload[f] !== undefined) log(`  ~ type ${f} from spec`);
  if (report.aliases) log(`  ~ type aliases from spec`);

  if (report.delete.length && !allowDelete) {
    log("aborting: refusing to delete properties without --allow-delete");
    process.exitCode = 1;
    return;
  }
  if (dryRun) { log("dry run; nothing written"); return; }
  await c.request("POST", "catalog.entityTypes.update", { body: payload });
  const dcAfter = (await fetchDataCloudIds(c, { identifier, log: stderrLogger })) ?? dc;
  writeJson(lockPathFor(specPath), makeLock({ spec, built, dc: dcAfter, previous: lock }));
  log("updated; lock written");
}

// ---------- CLI ----------

const [cmd, specArg, ...rest] = process.argv.slice(2);
const usage = "usage: node scripts/entity-type.mjs build|drift|pull|apply <spec.json> [out.json] [--dry-run] [--allow-delete] [--repair]";
if (!cmd || !specArg) { console.error(usage); process.exit(2); }
const specPath = path.resolve(specArg);
try {
  if (cmd === "build") {
    const out = JSON.stringify(build(readJson(specPath)), null, 2) + "\n";
    const target = rest.find((a) => !a.startsWith("--"));
    if (target) fs.writeFileSync(target, out); else process.stdout.write(out);
  } else if (cmd === "drift") await drift(specPath, { repair: rest.includes("--repair") });
  else if (cmd === "pull") await pull(specPath);
  else if (cmd === "apply") await apply(specPath, { dryRun: rest.includes("--dry-run"), allowDelete: rest.includes("--allow-delete") });
  else { console.error(usage); process.exit(2); }
} catch (e) {
  console.error(e.message);
  if (e.body) console.error(JSON.stringify(e.body, null, 2));
  process.exit(1);
}

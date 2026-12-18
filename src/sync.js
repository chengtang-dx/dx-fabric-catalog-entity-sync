// Diff desired entities (from SQL) against existing catalog entities and apply changes.
import {
  isManaged,
  issueIdFromIdentifier,
  ORPHANED_SINCE_PROPERTY,
  SYNC_STATUS_PROPERTY,
} from "./mapping.js";

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** Parse a date property value. DX returns dates as "YYYY-MM-DD" or "MM/DD/YYYY" depending on endpoint. */
export function parseDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return Date.UTC(+m[3], +m[1] - 1, +m[2]);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function daysBetween(from, to) {
  const a = parseDate(from);
  const b = parseDate(to);
  if (a === null || b === null) return null;
  return Math.floor((b - a) / 86_400_000);
}

/**
 * True if applying `desired` would change `existing`. Only compares fields the SQL
 * mapping actually sets; omitted fields are left untouched by the upsert API.
 */
// DX accepts ISO dates (YYYY-MM-DD) on write but returns date properties as MM/DD/YYYY,
// so date-shaped values are compared by calendar day rather than by string.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const US_DATE = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
function isDateLike(value) {
  return typeof value === "string" && (ISO_DATE.test(value) || US_DATE.test(value));
}
function propertyEquals(have, want) {
  if (isDateLike(have) && isDateLike(want)) return parseDate(have) === parseDate(want);
  return stableStringify(have) === stableStringify(want);
}

export function hasChanges(desired, existing) {
  if (!existing) return true;
  if (desired.name !== undefined && desired.name !== (existing.name ?? undefined)) return true;
  if (desired.description !== undefined && desired.description !== (existing.description ?? undefined)) return true;

  if (desired.owner_team_ids) {
    const have = (existing.owner_teams ?? []).map((t) => t.id).sort();
    if (stableStringify(have) !== stableStringify([...desired.owner_team_ids].sort())) return true;
  }
  if (desired.owner_user_emails) {
    const have = (existing.owner_users ?? []).map((u) => String(u.email ?? "").toLowerCase()).sort();
    const want = desired.owner_user_emails.map((e) => e.toLowerCase()).sort();
    if (stableStringify(have) !== stableStringify(want)) return true;
  }

  for (const [key, want] of Object.entries(desired.properties ?? {})) {
    const have = existing.properties?.[key];
    if (want === null) {
      if (have !== undefined && have !== null) return true;
      continue;
    }
    if (!propertyEquals(have, want)) return true;
  }
  return false;
}

export function plan({ desired, existing }) {
  const existingById = new Map(existing.map((e) => [e.identifier, e]));
  const desiredIds = new Set(desired.map((e) => e.identifier));

  const create = [];
  const update = [];
  const unchanged = [];
  for (const entity of desired) {
    const current = existingById.get(entity.identifier);
    if (!current) create.push(entity);
    else if (hasChanges(entity, current)) update.push(entity);
    else unchanged.push(entity);
  }

  // In the catalog but not returned by the SQL this run.
  const missing = existing.filter((e) => !desiredIds.has(e.identifier));
  const orphaned = missing.filter(isManaged); // ours: mark (and maybe later delete)
  const unmanaged = missing.filter((e) => !isManaged(e)); // not ours: never touch
  const toMark = orphaned.filter((e) => e.properties?.[SYNC_STATUS_PROPERTY] !== "orphaned");

  return { create, update, unchanged, orphaned, toMark, unmanaged, managedCount: existing.filter(isManaged).length };
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = [];
  let next = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Nightly path: upsert creates/updates and mark newly orphaned entities. Never deletes. */
export async function apply({ client, plan, type, dryRun, concurrency = 4, today = todayUtc(), log = console }) {
  const tag = dryRun ? "[dry-run]" : "[apply]";
  const errors = [];

  const upserts = [...plan.create, ...plan.update];
  await mapWithConcurrency(upserts, concurrency, async (entity) => {
    const action = plan.create.includes(entity) ? "create" : "update";
    log.info(`${tag} ${action} ${entity.identifier}`);
    if (dryRun) return;
    try {
      await client.upsertEntity(entity);
    } catch (err) {
      log.error(`${tag} ${action} ${entity.identifier} failed: ${err.message}`);
      errors.push({ action, identifier: entity.identifier, error: err });
    }
  });

  await mapWithConcurrency(plan.toMark, concurrency, async (entity) => {
    log.info(`${tag} mark orphaned ${entity.identifier}`);
    if (dryRun) return;
    try {
      await client.upsertEntity({
        identifier: entity.identifier,
        type,
        properties: { [SYNC_STATUS_PROPERTY]: "orphaned", [ORPHANED_SINCE_PROPERTY]: today },
      });
    } catch (err) {
      log.error(`${tag} mark orphaned ${entity.identifier} failed: ${err.message}`);
      errors.push({ action: "mark-orphaned", identifier: entity.identifier, error: err });
    }
  });

  for (const entity of plan.unmanaged) {
    log.info(`${tag} skip unmanaged ${entity.identifier} (no ${"managed_by"} marker)`);
  }

  return { errors };
}

/**
 * Manual path (DELETE_ORPHANS=true): delete orphaned entities that have been orphaned for
 * at least `graceDays`, whose Jira issue is confirmed gone, subject to guards.
 *
 * confirmIssues(issueIds) -> Map<issueId, { deleted: boolean }> for ids that still exist in jira_issues.
 */
export async function deleteOrphans({
  client,
  plan,
  graceDays,
  maxPercent,
  maxCount,
  force,
  healthy,
  confirmIssues,
  dryRun,
  today = todayUtc(),
  log = console,
}) {
  const tag = dryRun ? "[dry-run]" : "[delete]";
  const errors = [];
  const result = { deleted: [], skipped: [], errors };

  if (plan.orphaned.length === 0) {
    log.info(`${tag} no orphaned entities`);
    return result;
  }

  if (!healthy && !force) {
    log.error(`${tag} Jira data looks stale (see sql/health.sql); skipping deletes. Set FORCE_DELETE=true to override.`);
    return result;
  }

  // Grace window.
  const aged = [];
  for (const e of plan.orphaned) {
    const since = e.properties?.[ORPHANED_SINCE_PROPERTY];
    const age = since ? daysBetween(since, today) : null;
    if (age === null || age < graceDays) {
      result.skipped.push({ identifier: e.identifier, reason: `orphaned ${age ?? "?"}d < grace ${graceDays}d` });
    } else aged.push(e);
  }

  // Confirm against Jira: delete only if the issue is gone or soft-deleted in jira_issues.
  const candidates = [];
  const byIssueId = new Map();
  for (const e of aged) {
    const issueId = issueIdFromIdentifier(e.identifier);
    if (!issueId) {
      result.skipped.push({ identifier: e.identifier, reason: "identifier not in <id>_<source_id>_<instance_id> format" });
      continue;
    }
    byIssueId.set(issueId, e);
  }
  const found = byIssueId.size ? await confirmIssues([...byIssueId.keys()]) : new Map();
  for (const [issueId, e] of byIssueId) {
    const row = found.get(issueId);
    if (row && !row.deleted) {
      result.skipped.push({ identifier: e.identifier, reason: "issue still live in jira_issues (filtered out by SQL)" });
    } else candidates.push(e);
  }

  // Threshold guard.
  const pct = plan.managedCount ? (100 * candidates.length) / plan.managedCount : 0;
  if (!force && (candidates.length > maxCount || pct > maxPercent)) {
    log.error(
      `${tag} refusing to delete ${candidates.length} entities (${pct.toFixed(1)}% of ${plan.managedCount} managed); ` +
        `limits are ${maxCount} / ${maxPercent}%. Set FORCE_DELETE=true to override.`,
    );
    for (const e of candidates) result.skipped.push({ identifier: e.identifier, reason: "threshold guard" });
    return result;
  }

  for (const e of candidates) {
    log.info(`${tag} delete ${e.identifier}`);
    if (dryRun) {
      result.deleted.push(e.identifier);
      continue;
    }
    try {
      await client.deleteEntity(e.identifier);
      result.deleted.push(e.identifier);
    } catch (err) {
      log.error(`${tag} delete ${e.identifier} failed: ${err.message}`);
      errors.push({ action: "delete", identifier: e.identifier, error: err });
    }
  }
  return result;
}

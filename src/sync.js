// Diff desired entities (from SQL) against existing catalog entities and apply changes.
//
// The SQL result is the source of truth: a row without an entity is created, an entity whose name changed is
// updated, and a managed entity the SQL no longer returns is deleted on the same run. Entities without our marker
// are never touched.
import { isManaged } from "./mapping.js";

/** True if applying `desired` would change `existing`: a different name, or the marker missing. */
export function hasChanges(desired, existing) {
  if (!existing) return true;
  if (desired.name !== undefined && desired.name !== (existing.name ?? undefined)) return true;
  return !isManaged(existing);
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
  return {
    create,
    update,
    unchanged,
    delete: missing.filter(isManaged), // ours: delete
    unmanaged: missing.filter((e) => !isManaged(e)), // not ours: never touch
  };
}

async function mapWithConcurrency(items, concurrency, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

/** Upsert creates/updates, then delete managed entities the SQL no longer returns. */
export async function apply({ client, plan, dryRun, concurrency = 4, log = console }) {
  const tag = dryRun ? "[dry-run]" : "[apply]";
  const errors = [];

  await mapWithConcurrency([...plan.create, ...plan.update], concurrency, async (entity) => {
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

  for (const entity of plan.unmanaged) log.info(`${tag} skip unmanaged ${entity.identifier} (no managed_by marker)`);

  await mapWithConcurrency(plan.delete, concurrency, async (entity) => {
    log.info(`${tag} delete ${entity.identifier}`);
    if (dryRun) return;
    try {
      await client.deleteEntity(entity.identifier);
    } catch (err) {
      log.error(`${tag} delete ${entity.identifier} failed: ${err.message}`);
      errors.push({ action: "delete", identifier: entity.identifier, error: err });
    }
  });

  return { errors };
}

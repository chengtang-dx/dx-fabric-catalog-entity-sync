import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { DxClient, stderrLogger } from "./dx-client.js";
import { rowToEntity } from "./mapping.js";
import { plan, apply, deleteOrphans, todayUtc } from "./sync.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const log = stderrLogger;

// JSON results from studio.queryRuns.results are capped at this many rows.
const API_ROW_CAP = 1000;

function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}
const flag = (name) => env(name, "false").toLowerCase() === "true";

async function main() {
  const queryOnly = process.argv.includes("--query-only");
  const dryRun = flag("DRY_RUN");
  const type = env("DX_ENTITY_TYPE", "idea");
  const concurrency = Number(env("SYNC_CONCURRENCY", "4"));
  const today = todayUtc();

  // Delete path is manual-only (workflow_dispatch). Scheduled runs never delete.
  const deleteEnabled = flag("DELETE_ORPHANS");
  const force = flag("FORCE_DELETE");
  const graceDays = Number(env("ORPHAN_GRACE_DAYS", "3"));
  const maxPercent = Number(env("ORPHAN_DELETE_MAX_PERCENT", "10"));
  const maxCount = Number(env("ORPHAN_DELETE_MAX_COUNT", "25"));
  const healthMaxAgeDays = Number(env("SYNC_HEALTH_MAX_AGE_DAYS", "3"));

  const client = new DxClient({
    token: process.env.DX_API_TOKEN,
    baseUrl: env("DX_API_BASE_URL", "https://api.getdx.com"),
  });

  const sqlPath = path.resolve(ROOT, env("SQL_FILE", "sql/ideas.sql"));
  const sql = await readFile(sqlPath, "utf8");
  log.info(`Running ${path.relative(ROOT, sqlPath)} (entity type: ${type}, dry run: ${dryRun}, delete orphans: ${deleteEnabled})`);

  const rows = await client.queryObjects(sql);
  if (rows.length >= API_ROW_CAP) {
    throw new Error(
      `query returned ${rows.length} rows, which hits the ${API_ROW_CAP}-row JSON cap of studio.queryRuns.results; ` +
        `narrow the SQL or add pagination before syncing`,
    );
  }
  if (rows.length === 0) {
    // An empty result must never be interpreted as "everything is orphaned".
    throw new Error("query returned 0 rows; aborting before planning anything");
  }

  if (queryOnly) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  const desired = rows.map((row) => rowToEntity(row, { type }));
  const ids = new Set();
  for (const e of desired) {
    if (ids.has(e.identifier)) throw new Error(`duplicate identifier in SQL results: ${e.identifier}`);
    ids.add(e.identifier);
  }

  const existing = await client.listEntities({ type });
  log.info(`Catalog has ${existing.length} existing "${type}" entities`);

  const p = plan({ desired, existing });
  log.info(
    `Plan: ${p.create.length} create, ${p.update.length} update, ${p.unchanged.length} unchanged, ` +
      `${p.orphaned.length} orphaned (${p.toMark.length} newly), ${p.unmanaged.length} unmanaged skipped`,
  );

  const { errors } = await apply({ client, plan: p, type, dryRun, concurrency, today, log });

  if (deleteEnabled) {
    const health = await client.queryObjects(await readFile(path.resolve(ROOT, "sql/health.sql"), "utf8"));
    const newest = health[0]?.newest_update ? new Date(health[0].newest_update) : null;
    const ageDays = newest ? (Date.now() - newest.getTime()) / 86_400_000 : Infinity;
    const healthy = ageDays <= healthMaxAgeDays;
    log.info(`Jira data health: newest issue update ${newest?.toISOString() ?? "unknown"} (${ageDays.toFixed(1)}d old, limit ${healthMaxAgeDays}d) -> ${healthy ? "ok" : "STALE"}`);

    const confirmSql = await readFile(path.resolve(ROOT, "sql/confirm-issues.sql"), "utf8");
    const confirmIssues = async (issueIds) => {
      const found = await client.queryObjects(confirmSql, { variables: { issue_ids: issueIds } });
      return new Map(found.map((r) => [String(r.id), { deleted: r.deleted_at !== null && r.deleted_at !== "" }]));
    };

    const del = await deleteOrphans({
      client, plan: p, graceDays, maxPercent, maxCount, force, healthy, confirmIssues, dryRun, today, log,
    });
    log.info(`Delete: ${del.deleted.length} deleted, ${del.skipped.length} skipped`);
    for (const s of del.skipped) log.info(`  skipped ${s.identifier}: ${s.reason}`);
    errors.push(...del.errors);
  }

  if (errors.length) {
    log.error(`${errors.length} operation(s) failed`);
    process.exitCode = 1;
  } else {
    log.info("Sync complete");
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  if (err.body) console.error(JSON.stringify(err.body, null, 2));
  process.exit(1);
});

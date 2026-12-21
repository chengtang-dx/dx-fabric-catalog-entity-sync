import { readFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { DxClient, stderrLogger } from "./dx-client.js";
import { rowToEntity } from "./mapping.js";
import { plan, apply } from "./sync.js";
import { ensureEntityType } from "./entity-type.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SPECS_DIR = path.join(ROOT, "specs");
const SQL_DIR = path.join(ROOT, "sql");
const log = stderrLogger;

function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}
const flag = (name) => env(name, "false").toLowerCase() === "true";

/**
 * Every entity type is a file pair named by its identifier: specs/<type>.json (the entity type spec) and
 * sql/<type>.sql (the membership query). Adding a type is adding both files. A spec may set "enabled": false to
 * pause its type without deleting the files.
 */
function discoverTypes() {
  const specFiles = readdirSync(SPECS_DIR).filter((f) => f.endsWith(".json")).sort();
  if (!specFiles.length) throw new Error(`no entity type specs found in specs/ (expected specs/<type>.json + sql/<type>.sql)`);

  const types = specFiles.map((file) => {
    const name = file.slice(0, -".json".length);
    const specPath = path.join(SPECS_DIR, file);
    const spec = JSON.parse(readFileSync(specPath, "utf8"));
    if (spec.identifier !== name) {
      throw new Error(`specs/${file}: "identifier" is "${spec.identifier}" but the file is named "${name}"; they must match`);
    }
    const sqlPath = path.join(SQL_DIR, `${name}.sql`);
    if (!existsSync(sqlPath)) throw new Error(`specs/${file} has no membership query; add sql/${name}.sql`);
    return { name, spec, sqlPath, enabled: spec.enabled !== false };
  });

  const known = new Set(types.map((t) => t.name));
  for (const f of readdirSync(SQL_DIR).filter((f) => f.endsWith(".sql"))) {
    const name = f.slice(0, -".sql".length);
    if (!known.has(name)) log.warn(`sql/${f} has no spec (specs/${name}.json); ignored`);
  }
  return types;
}

/** Sync one entity type. Returns the number of failed operations. */
async function syncType({ client, t, dryRun, concurrency }) {
  const sql = await readFile(t.sqlPath, "utf8");
  log.info(`[${t.name}] running ${path.relative(ROOT, t.sqlPath)} (dry run: ${dryRun})`);

  const rows = await client.queryObjects(sql);
  // Zero rows is a valid result: the catalog should then hold no managed entities, and the plan deletes them all.

  const type = await ensureEntityType(client, { spec: t.spec, dryRun, log });

  const desired = rows.map((row) => rowToEntity(row, { type }));
  const ids = new Set();
  for (const e of desired) {
    if (ids.has(e.identifier)) throw new Error(`duplicate identifier in SQL results: ${e.identifier}`);
    ids.add(e.identifier);
  }

  const existing = await client.listEntities({ type });
  log.info(`[${t.name}] catalog has ${existing.length} existing "${type}" entities`);

  const p = plan({ desired, existing });
  log.info(
    `[${t.name}] plan: ${p.create.length} create, ${p.update.length} update, ${p.unchanged.length} unchanged, ` +
      `${p.delete.length} delete, ${p.unmanaged.length} unmanaged skipped`,
  );

  const { errors } = await apply({ client, plan: p, dryRun, concurrency, log });
  return errors.length;
}

async function main() {
  const dryRun = flag("DRY_RUN");
  const concurrency = Number(env("SYNC_CONCURRENCY", "4"));
  const client = new DxClient({ token: process.env.DX_API_TOKEN });

  const types = discoverTypes();
  log.info(`Entity types: ${types.map((t) => t.name + (t.enabled ? "" : " (disabled)")).join(", ")}`);

  // Each type runs on its own; a failure in one is reported and the others still complete.
  let failed = 0;
  for (const t of types) {
    if (!t.enabled) continue;
    try {
      failed += await syncType({ client, t, dryRun, concurrency });
    } catch (err) {
      failed += 1;
      log.error(`[${t.name}] ${err.stack || err.message}`);
      if (err.body) log.error(JSON.stringify(err.body, null, 2));
    }
  }

  if (failed) {
    log.error(`${failed} operation(s) failed`);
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

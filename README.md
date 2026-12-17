# dx-fabric-catalog-entity-sync

Scheduled GitHub Actions job that creates and updates DX Software Catalog entities from a
Data Cloud SQL query. Workaround until DX ships SQL-based entity creation natively.

Flow, once a day at 18:00 UTC:

1. Run `sql/ideas.sql` via `studio.queryRuns.execute` / `info` / `results`.
2. Map each row to an entity payload (`src/mapping.js`). Every entity gets the sync-owned
   properties `managed_by`, `sync_status = active`, `orphaned_since = null`.
3. List existing entities of `DX_ENTITY_TYPE` via `catalog.entities.list`.
4. Diff and upsert new/changed entities via `catalog.entities.upsert` (`src/sync.js`).
5. Entities carrying our `managed_by` marker that the SQL no longer returns are marked
   `sync_status = orphaned` with `orphaned_since = <today>`. Entities without the marker are never touched.
6. **Nothing is deleted on scheduled runs.** Deletion is a manual, guarded `workflow_dispatch` (below).

## Entity identity

- `identifier` = `<jira_issues.id>_<source_id>_<jira_instance_id>`, unique across Jira instances and customers.
- `name` = Jira issue key. `description` is reserved for the summary if richer entities are wanted later.

## Entity type requirements

The target entity type needs these properties (identifiers must match):

| Property         | Type   | Purpose                                              |
| ---------------- | ------ | ---------------------------------------------------- |
| `managed_by`     | text   | Marker; set to `dx-fabric-catalog-entity-sync`       |
| `sync_status`    | select | `active` / `orphaned`                                |
| `orphaned_since` | date   | First run the idea went missing; cleared if it returns |

Plus one property per extra column the SQL returns.

## Deleting orphans (manual)

Run the workflow manually with **delete_orphans** checked. An orphan is deleted only if all of these hold:

1. It carries our `managed_by` marker.
2. `orphaned_since` is at least `ORPHAN_GRACE_DAYS` old (default 3).
3. `sql/confirm-issues.sql` shows the Jira issue is gone or has `deleted_at` set. Issues that are still live
   (e.g. moved out of the filtered project) are skipped and only logged.
4. Jira data is fresh: `sql/health.sql` newest update is within `SYNC_HEALTH_MAX_AGE_DAYS` (default 3).
   A broken connection skips the whole delete phase.
5. Candidates are within `ORPHAN_DELETE_MAX_COUNT` (25) and `ORPHAN_DELETE_MAX_PERCENT` (10) of managed entities.

**force_delete** bypasses guards 4 and 5 only. A query returning zero rows aborts the run before any planning.
To automate deletion later, set `DELETE_ORPHANS=true` on the scheduled job; all guards still apply.

## Setup

1. Create a DX Web API token with scopes `datacloud:query`, `catalog:read`, `catalog:write:entities`.
2. Add it as the repository secret `DX_API_TOKEN`.
3. Set repository variable `DX_ENTITY_TYPE` (default `idea`). Optional: `DX_API_BASE_URL`, `ORPHAN_GRACE_DAYS`,
   `ORPHAN_DELETE_MAX_PERCENT`, `ORPHAN_DELETE_MAX_COUNT`.
4. Make sure the entity type exists in DX with the properties above.

## Running locally

```bash
cp .env.example .env   # fill in DX_API_TOKEN
set -a; source .env; set +a   # or: export DX_API_TOKEN="$CLI_<ACCOUNT>"

npm run query          # print the SQL result as JSON, no catalog calls
npm run sync:dry-run   # show the create/update/orphan plan
npm run sync           # apply (never deletes)
DELETE_ORPHANS=true npm run sync   # apply + guarded delete
```

## Environment variables

| Variable                    | Default                 | Purpose                                          |
| --------------------------- | ----------------------- | ------------------------------------------------ |
| `DX_API_TOKEN`              | required                | Web API bearer token                             |
| `DX_API_BASE_URL`           | `https://api.getdx.com` | API host                                         |
| `DX_ENTITY_TYPE`            | `idea`                  | Entity type identifier to create/sync            |
| `SQL_FILE`                  | `sql/ideas.sql`         | Query to run, relative to repo root              |
| `DRY_RUN`                   | `false`                 | Plan only, no writes                             |
| `SYNC_CONCURRENCY`          | `4`                     | Parallel upserts                                 |
| `DELETE_ORPHANS`            | `false`                 | Enable the guarded delete phase                  |
| `FORCE_DELETE`              | `false`                 | Bypass threshold and health guards               |
| `ORPHAN_GRACE_DAYS`         | `3`                     | Min days an entity must be orphaned before delete |
| `ORPHAN_DELETE_MAX_COUNT`   | `25`                    | Abort deletes above this many candidates         |
| `ORPHAN_DELETE_MAX_PERCENT` | `10`                    | Abort deletes above this % of managed entities   |
| `SYNC_HEALTH_MAX_AGE_DAYS`  | `3`                     | Skip deletes if Jira data is older than this     |

## Notes

- The workflow can be triggered manually (Actions > Sync DX catalog entities > Run workflow) with dry-run,
  delete-orphans and force-delete toggles.
- JSON query results are capped at 1000 rows by the API. The sync fails rather than treating a truncated result as the full set.
- `catalog.entities.list` accepts `limit` up to 50.
- The `dx_catalog_*` tables in Data Cloud lag the catalog API by days for new entities, so the sync uses the API list
  as the source of truth for what exists.
- No runtime dependencies. Requires Node 20+.

## Status

- Smoke-tested end to end against a test account: full create, idempotent rerun, orphan marking, and the guarded
  manual delete (exercised with a seeded fake entity).
- Deletion stays manual until there is enough run history to trust automating it.

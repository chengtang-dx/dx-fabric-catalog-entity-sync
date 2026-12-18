# dx-fabric-catalog-entity-sync

Scheduled GitHub Actions job that creates and updates DX Software Catalog entities from a
Data Cloud SQL query. Workaround until DX ships SQL-based entity creation natively.

Flow, once a day at 18:17 UTC:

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
- `name` = Jira issue key, `jira_url` = link back to Jira. The entity description is left empty; the issue summary
  is a computed property so it stays current without a sync run.
- Everything else about an idea is a **computed property** on the entity type (below), so the sync only has to
  manage membership and DX keeps the values current on its own.

## Entity type

The target entity type needs these sync-owned properties (identifiers must match):

| Property         | Type   | Purpose                                              |
| ---------------- | ------ | ---------------------------------------------------- |
| `managed_by`     | text   | Marker; set to `dx-fabric-catalog-entity-sync`       |
| `sync_status`    | select | `active` / `orphaned`                                |
| `orphaned_since` | date   | First run the idea went missing; cleared if it returns |
| `jira_url`       | url    | Optional; set from the SQL `jira_url` column         |

Plus one regular property per extra column the SQL returns, if you choose to push values.

### Computed properties (recommended)

Instead of pushing field values through the sync, define them as **computed properties**: each one is a SQL query
that DX runs hourly against Data Cloud for every entity of the type. They are system properties, so nobody can edit
their values in the UI or via the API, they never drift from Jira, and scorecard checks read them straight from
`dx_catalog_entity_properties`. The sync then only creates and orphans entities.

`scripts/entity-type.mjs` manages the entity type from a short spec that names the Jira fields:

```bash
cp specs/example-jira-ideas.json specs/my-ideas.json         # edit: identifier, name, fields
node scripts/entity-type.mjs apply specs/my-ideas.json --dry-run   # show what would change
node scripts/entity-type.mjs apply specs/my-ideas.json             # create or update the type in DX
node scripts/entity-type.mjs drift specs/my-ideas.json             # report how DX differs from the spec (read-only)
node scripts/entity-type.mjs pull  specs/my-ideas.json             # copy UI edits (names, order, ...) back into the spec
node scripts/entity-type.mjs build specs/my-ideas.json             # just print the full definition
```

Supported sources: `field` (custom field by name), `people` (every name in a user picker), `checkbox`,
`number`, `date` (plain or `{"start":..}` ranges), `status`, `assignee`, `summary`, `key`, `created_at`,
`updated_at`, `source_url`, `project_name`, `project_key`, `issue_link_count`, and `sql` for anything custom. Queries use the batch format
(`$entity_identifiers`) and join to `jira_issues.id` through the identifier, so an entity type with hundreds
of ideas computes in a handful of queries. Computed output types are `string` and `number` (no date, boolean or
select), so dates arrive as `YYYY-MM-DD` text and checkboxes as `true` / `false` text.

Entity type aliases stay off (`"aliases": {}`) by default. The `jira_project` alias in particular is designed for
one entity per Jira project and auto-assigns by project key, which does not fit one entity per issue.

Set `SPEC_FILE` (repo variable or env) so the sync knows the spec; commit the spec and its `<spec>.lock.json`.

### Entity type ownership

Catalog admins may change the entity type in DX after the repo created it, and the sync respects those changes.
Each property has one owner:

| Owner  | Which properties                                                    | Rules                                                                                                                                       |
| ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync` | `managed_by`, `sync_status`, `orphaned_since`, and any spec property with a plain `type` (e.g. `jira_url`) | The sync writes their values every run and cannot work without them. Deleting one in DX is an error: every sync run **recreates** it (values already on entities are gone until the next run rewrites them). Change them via the spec. |
| `code` | Spec properties with a `source` (computed)                           | The repo creates them. After that, renaming, re-describing, hiding, reordering, **editing the SQL**, or **deleting** them in DX is respected; the sync never puts them back. |
| `ui`   | Properties added in DX that the spec does not know                   | Never touched. The sync writes no values for them, and entity upserts merge, so hand-entered values survive every run.                      |

The spec is **not** rewritten to follow DX. It stays the record of what the repo defined, and every sync run logs the
difference as a drift report (also in the GitHub Actions job summary): deleted, renamed, SQL edited (with both
versions), recreated, added in DX, order changed. Use it when you want to turn a UI change into a deliberate code
change, or run `pull` to adopt presentation and order into the spec.

Internal ids: the Web API has none, but Data Cloud does (`dx_catalog_entity_types.id`, `dx_catalog_properties.id`).
The lock file records them, so a property deleted and recreated under the same identifier is recognised as not
the original (and treated as `ui`-owned), and a type whose identifier was renamed in DX is found again and the
sync carries on under the new identifier with a warning. Data Cloud trails the API by minutes; a property created
seconds ago may show "not in Data Cloud yet".

`apply` pushes deliberate spec changes. It fetches first and does a three-way merge per field with the lock as the
base (the spec as of the last apply): a field changed in the spec since then wins, anything else is kept as DX has
it. Properties in the spec but deleted in DX are skipped (only `sync`-owned ones are recreated). Removing a property
from the spec deletes it in DX only with `--allow-delete`. DX cannot change a property's type in place; `apply`
leaves such a property untouched and tells you to delete it in DX first.

To also stop manual edits of the sync-owned fields, mark the entity type **API-only** in Catalog Admin.

## Deleting orphans

The SQL result is the source of truth: what it returns is what belongs in the catalog. An entity it stops returning
is marked `sync_status = orphaned` with `orphaned_since` on that run, and deleted on a later run once it has been
orphaned for at least `ORPHAN_GRACE_DAYS` (default 1, so normally the next daily run). The one-day grace means a
transient connector hiccup does not delete and recreate entities. Set `ORPHAN_GRACE_DAYS=0` to delete in the same run.

Deletion is lossless for everything the repo manages: all computed values are recomputed if the idea comes back
under the same identifier. Hand-entered values on UI-added properties and the entity's scorecard history do not
come back.

Circuit breakers **fail the run** instead of deleting when the result looks wrong:

1. The query returned zero rows (aborts before planning anything).
2. Jira data is stale: `sql/health.sql` newest update is older than `SYNC_HEALTH_MAX_AGE_DAYS` (default 3).
3. More candidates than `ORPHAN_DELETE_MAX_COUNT` (25) or `ORPHAN_DELETE_MAX_PERCENT` (10) of managed entities,
   which is what a wrong project key or a dead connection looks like.

Only entities carrying our `managed_by` marker are ever deleted. **force_delete** (manual run) bypasses breakers 2
and 3 for a deliberate large cleanup. **delete_orphans** unchecked (or `DELETE_ORPHANS=false`) marks without deleting.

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
npm run sync:dry-run   # show the create/update/orphan/delete plan
npm run sync           # apply, including guarded deletes of entities orphaned on an earlier run
DELETE_ORPHANS=false npm run sync  # apply but only mark orphans, never delete
```

## Environment variables

| Variable                    | Default                 | Purpose                                          |
| --------------------------- | ----------------------- | ------------------------------------------------ |
| `DX_API_TOKEN`              | required                | Web API bearer token                             |
| `DX_API_BASE_URL`           | `https://api.getdx.com` | API host                                         |
| `DX_ENTITY_TYPE`            | `idea`                  | Entity type identifier to create/sync            |
| `SQL_FILE`                  | `sql/ideas.sql`         | Query to run, relative to repo root              |
| `SPEC_FILE`                 | unset                   | Entity type spec (repo path); enables the drift report and rename following |
| `DRY_RUN`                   | `false`                 | Plan only, no writes                             |
| `SYNC_CONCURRENCY`          | `4`                     | Parallel upserts                                 |
| `DELETE_ORPHANS`            | `true`                  | Delete orphans past the grace window (guarded); `false` = mark only |
| `FORCE_DELETE`              | `false`                 | Bypass threshold and health guards               |
| `ORPHAN_GRACE_DAYS`         | `1`                     | Min days an entity must be orphaned before delete (0 = same run) |
| `ORPHAN_DELETE_MAX_COUNT`   | `25`                    | Abort deletes above this many candidates         |
| `ORPHAN_DELETE_MAX_PERCENT` | `10`                    | Abort deletes above this % of managed entities   |
| `SYNC_HEALTH_MAX_AGE_DAYS`  | `3`                     | Skip deletes if Jira data is older than this     |

## Notes

- The workflow can be triggered manually (Actions > Sync DX catalog entities > Run workflow) with dry-run,
  delete-orphans (default on) and force-delete toggles.
- JSON query results are capped at 1000 rows by the API. The sync fails rather than treating a truncated result as the full set.
- `catalog.entities.list` accepts `limit` up to 50.
- The `dx_catalog_*` tables in Data Cloud trail the catalog API (about 25 minutes for a 671-entity batch), so the
  sync uses the API list as the source of truth for what exists.
- DX returns date property values as `MM/DD/YYYY` even though it accepts ISO dates; the change detector compares
  dates by calendar day so reruns report `unchanged`.
- `catalog.entities.upsert` merges: properties left out of the payload keep their values; only an explicit `null`
  clears one. That is what keeps hand-entered values on UI-added properties safe.
- No runtime dependencies. Requires Node 20+.

## Status

- Smoke-tested end to end against a test account: full create, idempotent rerun, orphan marking, and the guarded
  manual delete (exercised with a seeded fake entity).
- Deployed for a first customer with a thin membership query plus 41 computed properties generated from a spec.
- Deletion is automatic with a one-run grace and circuit breakers (decided after the first customer deployment).

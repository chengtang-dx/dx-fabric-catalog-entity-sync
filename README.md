# dx-fabric-catalog-entity-sync

## Goal

Insert Jira Product Discovery (JPD) ideas into the DX Software Catalog as entities, so DX Scorecards can check them,
without anyone maintaining the catalog by hand.

DX has no SQL-backed entity types yet, so this repo fills the gap: a Data Cloud SQL query decides which entities
exist, and DX computed properties keep every field current. The sync manages membership only.

## What the sync does

Once a day, a GitHub Actions job runs the sync for every entity type defined in the repo. For each one it:

1. **Runs the membership SQL** (`sql/<type>.sql`) against Data Cloud. Each row is one entity: `identifier`
   (`<jira_issues.id>_<source_id>_<jira_instance_id>`) and `name` (the Jira issue key).
2. **Brings the entity type in line with its spec** (`specs/<type>.json`): creates the type if it is missing,
   recreates spec properties that were deleted in DX, and resets ones that were edited. Properties someone added
   to the type in DX that the spec does not know are kept as they are.
3. **Lists the existing entities** of that type via the catalog API.
4. **Creates** entities for rows that have none, and **updates** the ones whose name changed.
5. **Deletes** entities the SQL no longer returns. The query result is the source of truth: zero rows means zero
   entities. Only entities carrying the `managed_by` marker are ever deleted; anything else in the type is left alone.

Every field on an entity (summary, status, PM, Priority tier, Source URL, dates, ...) is a **computed property**:
DX recomputes it hourly from Data Cloud, and nobody can edit it. The sync writes one property, the hidden
`managed_by` marker, and only ever deletes entities that carry it.

Deletes are lossless for everything the repo manages: an idea that comes back is recreated under the same identifier
and its values recompute. Scorecard history for the deleted entity does not come back.

A failure in one entity type is reported and the run ends non-zero, but the other types still complete.

## When it runs

Daily at **03:15 UTC** (19:15 PT during PST, 20:15 PDT), from `.github/workflows/dx-catalog-sync.yml`. It can also
be started by hand from Actions > Sync DX catalog entities > Run workflow, with a dry-run toggle.

## Configuration

One repository secret, `DX_API_TOKEN`: a DX Web API token with `datacloud:query`, `catalog:read` and
`catalog:write:entities`. Everything else is files in the repo.

## Entity types

Each entity type is a pair of files named by its DX identifier:

| File                | Purpose                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `specs/<type>.json` | Entity type spec: name, description, and every property as a computed source. Its `identifier` must equal `<type>`. |
| `sql/<type>.sql`    | Membership query returning `identifier` and `name`.                                                                 |

Current types: `jpd-idea` (LTK 2026 Roadmap, project `LTK26`).

To add a type: copy `examples/idea.json` and `examples/idea.sql` to `specs/<type>.json` and `sql/<type>.sql`, set
`identifier`, edit the fields and the project keys, and commit. The next scheduled run creates the type in DX and
fills it. To preview first:

```bash
node scripts/entity-type.mjs apply specs/<type>.json --dry-run   # what the sync would change on the type
node scripts/entity-type.mjs build specs/<type>.json             # print the full definition, no API calls
```

The spec is the source of truth for the properties it defines. To pause a type without deleting its files, add
`"enabled": false` to its spec.

> **Removing a property from an existing entity type.** Deleting a property from the spec only stops the sync from
> managing it. The property and its values stay on the entity type in DX until a catalog admin deletes it there
> (Catalog > Manage > the entity type). The sync never deletes properties, because a property it does not know may
> have been added in DX on purpose and it cannot tell the two cases apart.

Computed sources: `field`, `people`, `checkbox`, `number`, `date`, `status`, `assignee`, `summary`, `key`,
`created_at`, `updated_at`, `source_url`, `project_name`, `project_key`, `issue_link_count`, and `sql` for
anything custom.

To stop manual edits of entity names and the `managed_by` marker, mark the entity type **API-only** in Catalog
Admin. Computed properties are already read-only.

## Running locally

```bash
export DX_API_TOKEN="..."          # never dx auth login; the token is per process
npm run sync:dry-run               # show the create/update/delete plan per type
npm run sync                       # apply
```

Requires Node 20+, no dependencies.

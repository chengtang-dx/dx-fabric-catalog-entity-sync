-- Default query: one entity per live Jira Product Discovery (JPD) idea, bare minimum fields.
-- Customers needing richer entities copy this file and add columns (each becomes a property).
--
-- Result set contract (see src/mapping.js):
--   identifier         required, unique per entity
--   name / description optional
--   owner_team_ids / owner_user_emails  optional, comma-separated
--   any other column   becomes an entity property keyed by column name; "_"-prefixed columns are ignored
--
-- identifier = <jira_issues.id>_<source_id>_<jira_instance_id>: unique across Jira instances and
-- customers. src/mapping.js parses the leading id back out for the delete confirmation query.
-- name = Jira issue key.

SELECT
  i.id || '_' || i.source_id || '_' || i.jira_instance_id AS identifier,
  i.key                                                  AS name
FROM jira_issues i
JOIN jira_projects p ON p.id = i.project_id
WHERE p.project_type_key = 'product_discovery'
  AND p.deleted_at IS NULL
  AND i.deleted_at IS NULL
ORDER BY i.key

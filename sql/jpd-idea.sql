-- Membership query for the "jpd-idea" entity type (pairs with specs/jpd-idea.json).
-- One catalog entity per live idea in the listed Jira Product Discovery projects. To add a project, add its
-- key to the IN list below (and update the entity type description in the spec).
-- Membership only: identifier and name. Every field is a computed property defined in the spec.
SELECT
  i.id || '_' || i.source_id || '_' || i.jira_instance_id AS identifier,
  i.key                                                  AS name
FROM jira_issues i
JOIN jira_projects p ON p.id = i.project_id
WHERE p.key IN ('LTK26')
  AND p.project_type_key = 'product_discovery'
  AND p.deleted_at IS NULL
  AND i.deleted_at IS NULL
ORDER BY i.key

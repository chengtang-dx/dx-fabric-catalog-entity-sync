#!/usr/bin/env node
// Preview or push an entity type spec by hand. The daily sync does the same thing on every run, so this is only
// a convenience for checking a spec before committing it.
//
//   node scripts/entity-type.mjs build <spec.json>              print the API payload (no API calls)
//   node scripts/entity-type.mjs apply <spec.json> [--dry-run]  create or update the type in DX
//
// Needs DX_API_TOKEN for apply. Specs live at specs/<type>.json next to sql/<type>.sql; the file name must equal
// the spec's "identifier". Each property has either
//   "source": a computed source (field, people, checkbox, number, date, status, assignee, summary, key, created_at,
//             updated_at, source_url, project_name, project_key, issue_link_count, sql), or
//   "type":   a regular DX property type whose values the sync writes.
// See examples/idea.json.

import fs from "node:fs";
import path from "node:path";
import { DxClient, stderrLogger } from "../src/dx-client.js";
import { build, ensureEntityType } from "../src/entity-type.js";

const [cmd, specArg, ...rest] = process.argv.slice(2);
const usage = "usage: node scripts/entity-type.mjs build|apply <spec.json> [--dry-run]";
if (!cmd || !specArg) { console.error(usage); process.exit(2); }
const spec = JSON.parse(fs.readFileSync(path.resolve(specArg), "utf8"));

try {
  if (cmd === "build") {
    process.stdout.write(JSON.stringify(build(spec), null, 2) + "\n");
  } else if (cmd === "apply") {
    if (!process.env.DX_API_TOKEN) throw new Error("DX_API_TOKEN is not set");
    const client = new DxClient({ token: process.env.DX_API_TOKEN, log: { ...stderrLogger, info() {} } });
    await ensureEntityType(client, { spec, dryRun: rest.includes("--dry-run"), log: stderrLogger });
  } else { console.error(usage); process.exit(2); }
} catch (e) {
  console.error(e.message);
  if (e.body) console.error(JSON.stringify(e.body, null, 2));
  process.exit(1);
}

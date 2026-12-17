// Minimal DX Web API client (native fetch, no dependencies).
// Docs: https://docs.getdx.com/webapi/overview

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Progress logs go to stderr so stdout stays clean for data (e.g. --query-only JSON).
export const stderrLogger = { info: console.error, warn: console.error, error: console.error };

export class DxApiError extends Error {
  constructor(message, { method, status, body } = {}) {
    super(message);
    this.name = "DxApiError";
    this.method = method;
    this.status = status;
    this.body = body;
  }
}

export class DxClient {
  constructor({ token, baseUrl = "https://api.getdx.com", maxRetries = 4, log = stderrLogger } = {}) {
    if (!token) throw new Error("DX_API_TOKEN is required");
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.maxRetries = maxRetries;
    this.log = log;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(`${this.baseUrl}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let attempt = 0;
    for (;;) {
      const res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { ok: false, error: "non_json_response", raw: text };
      }

      // Retry on rate limiting and transient server errors.
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxRetries) {
        attempt += 1;
        const retryAfter = Number(res.headers.get("retry-after"));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
        this.log.warn(`[dx] ${path} -> ${res.status}; retrying in ${delay}ms (attempt ${attempt}/${this.maxRetries})`);
        await sleep(delay);
        continue;
      }

      if (!res.ok || json.ok === false) {
        throw new DxApiError(`${path} failed: ${res.status} ${json.error ?? ""} ${json.message ?? ""}`.trim(), {
          method: path,
          status: res.status,
          body: json,
        });
      }
      return json;
    }
  }

  // ---- Data Cloud (Data Studio) query -------------------------------------

  /**
   * Execute a read-only SQL query against Data Cloud and return { columns, rows }.
   * Runs are async: execute -> poll info -> fetch results.
   * JSON results are capped at 1000 rows by the API.
   */
  async query(sql, { variables, pollIntervalMs = 1000, timeoutMs = 10 * 60 * 1000 } = {}) {
    const started = await this.request("POST", "studio.queryRuns.execute", {
      body: variables ? { sql, variables } : { sql },
    });
    const id = started.query_run.id;
    this.log.info(`[dx] query run ${id} queued`);

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await sleep(pollIntervalMs);
      const info = await this.request("GET", "studio.queryRuns.info", { query: { id } });
      const { status, error } = info.query_run;
      if (status === "succeeded") break;
      if (status === "failed" || status === "expired") {
        throw new DxApiError(`query run ${id} ${status}: ${error?.code ?? ""} ${error?.message ?? ""}`.trim(), {
          method: "studio.queryRuns.info",
          body: info,
        });
      }
      if (Date.now() > deadline) throw new Error(`query run ${id} timed out after ${timeoutMs}ms`);
    }

    const res = await this.request("GET", "studio.queryRuns.results", { query: { id, format: "json" } });
    const { columns, rows } = res.results;
    this.log.info(`[dx] query run ${id} returned ${rows.length} row(s)`);
    return { columns, rows };
  }

  /** Same as query(), but returns an array of objects keyed by column name. */
  async queryObjects(sql, opts) {
    const { columns, rows } = await this.query(sql, opts);
    return rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
  }

  // ---- Catalog entities ----------------------------------------------------

  async listEntities({ type, limit = 50 } = {}) {
    // API max page size is 50.
    const entities = [];
    let cursor;
    do {
      const res = await this.request("GET", "catalog.entities.list", { query: { type, limit, cursor } });
      entities.push(...(res.entities ?? []));
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return entities;
  }

  async upsertEntity(entity) {
    // entity: { identifier, type, name?, description?, owner_team_ids?, owner_user_emails?, properties?, aliases? }
    return this.request("POST", "catalog.entities.upsert", { body: entity });
  }

  async deleteEntity(identifier) {
    return this.request("POST", "catalog.entities.delete", { query: { identifier } });
  }
}

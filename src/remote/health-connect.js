// Health Connect records from an Android phone, for what Google Health does not pass on, such as
// blood pressure. The open-source Life Dashboard app reads them on the phone and posts them here:
// https://github.com/owen282000/life-dashboard-companion-app/blob/main/docs/webhook.md

import { DurableObject } from "cloudflare:workers";

const MAX_BYTES = 20_000_000;
// Dense series that Google Health already has as proper daily figures.
const SKIPPED = new Set([
  "steps", "distance", "active_calories", "total_calories", "speed", "power", "cycling_pedaling_cadence", "steps_cadence", "floors_climbed",
  "elevation_gained", "wheelchair_pushes", "heart_rate", "heart_rate_variability", "oxygen_saturation", "respiratory_rate", "skin_temperature",
]);
const timeOf = (r) => Date.parse(r.time ?? r.start_time ?? r.session_end_time);

/** One person's records. Each has Health Connect's own id, so the same record sent twice is stored once. */
export class HealthConnectStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS records (type TEXT, uuid TEXT, at INTEGER, source TEXT, json TEXT, PRIMARY KEY (type, uuid)) WITHOUT ROWID");
    this.sql.exec("CREATE INDEX IF NOT EXISTS by_time ON records (type, at)");
  }

  /** Stores one request body of the app. Returns false if it is not JSON. */
  save(text) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return false;
    }
    if (payload?.test || payload?.source !== "health_connect") return true; // a test ping, or screen time
    this.ctx.storage.transactionSync(() => {
      for (const { type, uuid } of payload.deleted_records ?? []) this.sql.exec("DELETE FROM records WHERE type = ? AND uuid = ?", String(type), String(uuid));
      for (const [type, records] of Object.entries(payload)) {
        if (!Array.isArray(records) || SKIPPED.has(type)) continue;
        for (const record of records) {
          const at = timeOf(record ?? {});
          if (!record?.uuid || Number.isNaN(at)) continue; // not a record, such as daily_totals
          const { uuid, source, metadata: _metadata, ...values } = record;
          this.sql.exec("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?, ?)", type, String(uuid), at, String(source ?? ""), JSON.stringify(values));
        }
      }
    });
    return true;
  }

  /** What there is: per type and app the number of records and the first and last time. */
  summary() {
    return this.sql.exec("SELECT type, source, COUNT(*) AS records, MIN(at) AS first, MAX(at) AS last FROM records GROUP BY type, source ORDER BY type, records DESC").toArray();
  }

  /** The latest records of a type from `from` up to, not including, `until` (milliseconds), oldest first. */
  list(type, from, until, limit) {
    return this.sql
      .exec("SELECT source, json FROM records WHERE type = ? AND at >= ? AND at < ? ORDER BY at DESC LIMIT ?", type, from, until, limit)
      .toArray()
      .reverse()
      .map(({ source, json }) => ({ ...JSON.parse(json), source }));
  }

  clear() {
    this.sql.exec("DELETE FROM records");
  }
}

// The address and its secret follow from the person's Google id and this server's key, so there is
// nothing to store, and neither says who the person is.
async function derive(key, text) {
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const addressOf = (key, sub) => derive(key, `health-connect-address:${sub}`);
const secretOf = (key, address) => derive(key, `health-connect-secret:${address}`);
const storeAt = (env, address) => env.HEALTH_CONNECT.get(env.HEALTH_CONNECT.idFromName(address));

/** The store of a signed-in person. */
export async function healthConnectStore(env, key, sub) {
  if (!sub) throw new Error("Reconnect the Google Health connector in Claude once to use Health Connect data.");
  return storeAt(env, await addressOf(key, sub));
}

/** Link that fills in the address and the secret in the app on this phone. */
export async function pairingLink(key, sub, origin) {
  const address = await addressOf(key, sub);
  const fields = { v: "1", url: `${origin}/health-connect/${address}`, secret: await secretOf(key, address), name: "Google Health MCP", sources: "health_connect" };
  return `lifedashboard://pair#${Object.entries(fields).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")}`;
}

async function signatureIsValid(secret, body, header) {
  const signature = header?.match(/^sha256=([0-9a-f]{64})$/)?.[1];
  if (!signature) return false;
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", hmac, Uint8Array.from(signature.match(/../g), (byte) => parseInt(byte, 16)), body);
}

export function addHealthConnectRoutes(app, { cookieKey }) {
  app.post("/health-connect/:address", async (c) => {
    const answer = (status) => new Response(null, { status });
    if (Number(c.req.header("Content-Length")) > MAX_BYTES) return answer(413);
    const address = c.req.param("address");
    const body = await c.req.arrayBuffer();
    if (!(await signatureIsValid(await secretOf(await cookieKey(c.env), address), body, c.req.header("X-Signature")))) return answer(401);
    if (body.byteLength > MAX_BYTES) return answer(413);
    return answer((await storeAt(c.env, address).save(new TextDecoder().decode(body))) ? 204 : 400);
  });
}

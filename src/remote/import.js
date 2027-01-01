// Import page for workout history: MacroFactor and Strong have no API, so the person picks an
// export file, the browser turns it into records and this Worker keeps those in its own KV.

import { escapeHtml, page, readSession, saveState, SignInError } from "./consent.js";
import { googleAuthorizeUrl } from "./google.js";
import { healthConnectStore, pairingLink } from "./health-connect.js";

const NAMES = ["macrofactor-training", "macrofactor-sets", "macrofactor-days", "strong-training"];
const MAX_BYTES = 5_000_000;
const EMPTY = { imported_at: null, records: [] };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const storageKey = (sub, name) => `import:${sub}:${name}`;

/** Records the person imported earlier, or an empty list. */
export async function importedData(kv, sub, name) {
  if (!sub) throw new Error("Reconnect the Google Health connector in Claude once to use imported workouts.");
  return (await kv.get(storageKey(sub, name), "json")) ?? EMPTY;
}

const importPage = (phoneLink) =>
  page(
    "Import workouts",
    `<p>Choose one or more export files:</p><ul>` +
      `<li><b>MacroFactor, every set</b>: More → Data Export → Granular Export → Workout Log</li>` +
      `<li><b>MacroFactor, daily totals, food and weight</b>: More → Data Export → Quick Export (.xlsx)</li>` +
      `<li><b>Strong</b>: Settings → Export Strong Data (.csv)</li></ul>` +
      `<p><input id="file" type="file" accept=".xlsx,.csv" multiple style="font:inherit"></p><div id="log" role="status"></div>` +
      `<p><b>Android:</b> in Chrome, open ⋮ → Add to Home screen → Install. After that you can share an export straight to <i>Gym import</i> from the app that made it.</p>` +
      `<p style="color:#666;font-size:14px">The file is read in this browser. Only workouts with their notes, calories, macros, weight, body fat and expenditure are stored, in your own Cloudflare account. Importing again replaces the dates the new file covers.</p>` +
      `<h3>Health Connect, on Android</h3><p>Sends blood pressure and other records from your phone by itself. It uses <b>Life Dashboard</b>, an open-source app by someone else.</p><ol>` +
      `<li>Install it from <a href="https://f-droid.org/packages/com.owen282000.lifedashboard/">F-Droid</a> or <a href="https://github.com/owen282000/life-dashboard-companion-app/releases/latest">GitHub</a> (free), or <a href="https://play.google.com/store/apps/details?id=com.owen282000.lifedashboard">Google Play</a> (paid).</li>` +
      `<li>On the phone, tap <a href="${escapeHtml(phoneLink)}">Connect this phone</a>, then <b>Pair</b>. Keep this link to yourself: it holds your secret.</li>` +
      `<li>In the app, under <b>What to send</b>, pick the types and allow reading them.</li>` +
      `<li>Open <b>Send history</b>, tap <b>Grant history access</b> and send <b>All history</b>.</li></ol>` +
      `<form id="delete" method="post" action="/import/delete"><button style="font:inherit">Delete all imported data</button></form>` +
      `<link rel="manifest" href="/import.webmanifest"><script type="module" src="/import.js"></script>`,
    {
      headers: {
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; manifest-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );

export function addImportRoutes(app, { cookieKey, missingConfig, callbackUrl }) {
  const signedIn = async (c) => readSession(c.req.raw, await cookieKey(c.env));
  // The session cookie is SameSite=Lax; checking Origin as well keeps other sites from writing.
  const sameOrigin = (c) => c.req.header("Origin") === new URL(c.req.url).origin;
  const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

  app.get("/import", async (c) => {
    const incomplete = missingConfig(c.env);
    if (incomplete) return incomplete;
    const sub = await signedIn(c);
    if (sub) return importPage(await pairingLink(await cookieKey(c.env), sub, new URL(c.req.url).origin));
    const { state, setCookie } = await saveState(c.env.OAUTH_KV, { importPage: true });
    const Location = googleAuthorizeUrl(c.env, { redirectUri: callbackUrl(c), state, identityOnly: true });
    return new Response(null, { status: 302, headers: { Location, "Set-Cookie": setCookie } });
  });

  // The service worker answers this in the browser; it only gets here if that is not running.
  app.post("/import/share", () => new Response(null, { status: 303, headers: { Location: "/import" } }));

  app.get("/import/data/:name", async (c) => {
    const sub = await signedIn(c);
    if (!sub) return reply({ error: "not signed in" }, 401);
    if (!NAMES.includes(c.req.param("name"))) return reply({ error: "unknown name" }, 404);
    return reply(await importedData(c.env.OAUTH_KV, sub, c.req.param("name")));
  });

  app.put("/import/data/:name", async (c) => {
    const sub = await signedIn(c);
    if (!sub) return reply({ error: "not signed in" }, 401);
    if (!sameOrigin(c)) return reply({ error: "wrong origin" }, 403);
    if (!NAMES.includes(c.req.param("name"))) return reply({ error: "unknown name" }, 404);
    if (Number(c.req.header("Content-Length")) > MAX_BYTES) return reply({ error: "too large" }, 413);
    const text = await c.req.text();
    if (text.length > MAX_BYTES) return reply({ error: "too large" }, 413);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return reply({ error: "not JSON" }, 400);
    }
    if (!Array.isArray(data?.records) || !data.records.every((r) => DATE.test(r?.date))) return reply({ error: "unexpected data" }, 400);
    await c.env.OAUTH_KV.put(storageKey(sub, c.req.param("name")), JSON.stringify({ imported_at: new Date().toISOString(), records: data.records }));
    return reply({ records: data.records.length });
  });

  app.post("/import/delete", async (c) => {
    const sub = await signedIn(c);
    if (!sub) throw new SignInError("Your sign-in has expired. Open /import again.");
    if (!sameOrigin(c)) return reply({ error: "wrong origin" }, 403);
    await Promise.all(NAMES.map((name) => c.env.OAUTH_KV.delete(storageKey(sub, name))));
    await (await healthConnectStore(c.env, await cookieKey(c.env), sub)).clear();
    return page("Deleted", `<p>All imported data is gone. If the Life Dashboard app is connected, remove this server there too, or it will keep sending new records. <a href="/import">Import again</a></p>`);
  });
}

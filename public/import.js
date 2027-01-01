import { mergeDays, mergeTraining, parseExport } from "./parse-exports.js";

const input = document.querySelector("#file");
const log = document.querySelector("#log");
const say = (text) => log.appendChild(Object.assign(document.createElement("p"), { textContent: text }));

async function api(key, body) {
  const res = await fetch(`/import/data/${key}`, body && { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 401) throw new Error("Your sign-in has expired. Reload this page and try again.");
  if (!res.ok) throw new Error(`The server refused the data (${res.status}).`);
  return res.json();
}

async function save(key, added, merge) {
  if (!added.length) return;
  const { records } = await api(key);
  await api(key, { records: merge(records, added) });
  say(`✓ ${key}: ${added.length} records, ${added[0].date} to ${added.at(-1).date}`);
}

async function importFiles(files) {
  input.disabled = true;
  for (const file of files) {
    say(`Reading ${file.name}…`);
    try {
      const { source, training, sets, days } = await parseExport(await file.arrayBuffer());
      await save(`${source}-training`, training, mergeTraining);
      await save(`${source}-sets`, sets, mergeTraining);
      await save(`${source}-days`, days, mergeDays);
      say("Done. You can ask Claude about it now.");
    } catch (e) {
      say(`✗ ${file.name}: ${e.message}`);
    }
  }
  input.value = "";
  input.disabled = false;
}

input.addEventListener("change", () => importFiles([...input.files]));

// Files from the share menu (see import-sw.js). Another website could send files there too, so
// nothing is imported until the person agrees.
async function offerSharedFiles() {
  const cache = await caches.open("shared-files");
  const files = [];
  for (const request of await cache.keys()) {
    const name = new URL(request.url).searchParams.get("name");
    files.push(new File([await (await cache.match(request)).blob()], name));
  }
  await caches.delete("shared-files");
  if (!files.length) return;
  const button = Object.assign(document.createElement("button"), { id: "shared", textContent: `Import ${files.map((f) => f.name).join(", ")}` });
  button.style.cssText = "font:inherit;padding:12px 28px;border:0;border-radius:8px;background:#1a73e8;color:#fff";
  button.addEventListener("click", () => {
    button.remove();
    importFiles(files);
  });
  log.before(button);
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/import-sw.js", { scope: "/import" }).catch(() => {}); // only sharing needs it
  offerSharedFiles();
}

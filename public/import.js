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

input.addEventListener("change", async () => {
  input.disabled = true;
  for (const file of input.files) {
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
});

// Export parsing and the tools over imported workouts. All values are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { mergeDays, mergeTraining, parseExport } from "../public/parse-exports.js";
import { registerTools } from "../src/core/tools.js";

const buffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);

/** A zip file; every other entry is compressed, so both storage methods are covered. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const data = i % 2 ? deflateRawSync(Buffer.from(text)) : Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(i % 2 ? 8 : 0, 8);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(i % 2 ? 8 : 0, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return buffer(Buffer.concat([...locals, directory, end]));
}

const serial = (date) => Date.parse(date) / 864e5 + 25569;
const escape = (s) => s.replace(/&/g, "&amp;");

/** A workbook laid out like MacroFactor's: shared strings, serial dates and missing cells. */
function workbook(sheets) {
  const strings = [];
  const shared = (s) => (strings.includes(s) ? strings.indexOf(s) : strings.push(s) - 1);
  const names = Object.keys(sheets);
  const files = {
    "xl/workbook.xml": `<workbook><sheets>${names.map((n, i) => `<sheet name="${escape(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  };
  names.forEach((name, i) => {
    const rows = sheets[name].map((row, r) => {
      const cells = row.map((v, c) => {
        const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (v === null) return `<c r="${ref}" s="1"/>`;
        return typeof v === "string" && !/^\d{4}-/.test(v) ? `<c r="${ref}" t="s" s="2"><v>${shared(v)}</v></c>` : `<c r="${ref}" t="n"><v>${typeof v === "string" ? serial(v) : v}</v></c>`;
      });
      return `<row r="${r + 1}">${cells.join("")}</row>`;
    });
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`;
  });
  files["xl/sharedStrings.xml"] = `<sst>${strings.map((s) => `<si><t>${escape(s)}</t></si>`).join("")}</sst>`;
  return zip(files);
}

const MACROFACTOR = {
  "Calories & Macros": [["Date", "Calories (kcal)", "Protein (g)"], ["2026-03-02", 2500, 160], ["2026-03-03", 2600, 170]],
  "Scale Weight": [["Date", "Weight (lbs)", "Fat Percent"], ["2026-03-02", 200, null]],
  Expenditure: [["Date", "Expenditure"], ["2026-03-03", 2700], ["2026-03-04", 2700]],
  "Exercises - Total Sets": [["Date", "Leg Press (sets)", "Curl & Press (sets)"], ["2026-03-02", 3, null], ["2026-03-04", null, 2]],
  "Exercises - Total Reps": [["Date", "Leg Press (reps)", "Curl & Press (reps)"], ["2026-03-02", 30, null], ["2026-03-04", null, 16]],
  "Exercises - Heaviest Weight": [["Date", "Leg Press (kg)"], ["2026-03-02", 110]],
  "Exercises - Best Set Volume": [["Date", "Leg Press (kg)"], ["2026-03-02", 1200]],
  "Exercises - Best Set Reps": [["Date", "Leg Press (reps)"], ["2026-03-02", 12]],
};

test("a MacroFactor export becomes one record per day and exercise", async () => {
  const { source, training, days } = await parseExport(workbook(MACROFACTOR));
  assert.equal(source, "macrofactor");
  assert.deepEqual(training, [
    { date: "2026-03-02", exercise: "Leg Press", sets: 3, reps: 30, heaviest_kg: 110, best_set: "100x12" },
    { date: "2026-03-04", exercise: "Curl & Press", sets: 2, reps: 16 },
  ]);
  // Pounds are converted, and the expenditure repeated after the last food log is dropped.
  assert.deepEqual(days, [
    { date: "2026-03-02", kcal: 2500, protein_g: 160, weight_kg: 90.72 },
    { date: "2026-03-03", kcal: 2600, protein_g: 170, expenditure_kcal: 2700 },
  ]);
});

const csv = (...lines) => buffer(Buffer.from(lines.join("\r\n")));
const STRONG = csv(
  "Date,Workout,Exercise,Set,Weight (kg),Reps,RPE,Distance (m),Duration (s),Exercise Notes",
  '2025-05-01 18:00:00,"Push, A",Bench Press (Barbell),1,60,8,,,,"said ""ok"""',
  '2025-05-01 18:00:00,"Push, A",Bench Press (Barbell),2,65,5,9,,,',
  '2025-05-01 18:00:00,"Push, A",Running,1,,,,1500,600,',
  '2025-05-01 18:00:00,"Push, A",Pull Up,1,0,7,,,,',
);

test("a Strong export keeps every set", async () => {
  const { source, training } = await parseExport(STRONG);
  assert.equal(source, "strong");
  assert.deepEqual(training, [
    { date: "2025-05-01", exercise: "Bench Press (Barbell)", workout: "Push, A", notes: 'said "ok"', sets: 2, reps: 13, volume_kg: 805, heaviest_kg: 65, e1rm_kg: 76, best_set: "60x8", set_list: "60x8, 65x5@9" },
    { date: "2025-05-01", exercise: "Running", workout: "Push, A", sets: 1, duration_s: 600, distance_km: 1.5 },
    { date: "2025-05-01", exercise: "Pull Up", workout: "Push, A", sets: 1, reps: 7, set_list: "0x7" },
  ]);
});

test("other files are refused", async () => {
  await assert.rejects(parseExport(csv("a,b", "1,2")), /does not look like a Strong export/);
  await assert.rejects(parseExport(workbook({ Other: [["Date"], ["2026-01-01"]] })), /No workouts/);
});

test("importing again replaces the dates the file covers and keeps the rest", () => {
  const day = (date, sets) => ({ date, exercise: "Squat", sets });
  const old = [day("2026-01-01", 1), day("2026-01-05", 1), day("2026-01-09", 1)];
  // 5 January was deleted in the app; the older file does not reach 9 January.
  assert.deepEqual(mergeTraining(old, [day("2026-01-01", 2), day("2026-01-07", 2)]), [day("2026-01-01", 2), day("2026-01-07", 2), day("2026-01-09", 1)]);
  assert.deepEqual(mergeTraining(old, []), old);
  assert.deepEqual(mergeDays([{ date: "2026-01-01", kcal: 1, weight_kg: 80 }], [{ date: "2026-01-01", kcal: 2 }]), [{ date: "2026-01-01", kcal: 2, weight_kg: 80 }]);
});

async function call(name, args, stored = {}) {
  const tools = {};
  const server = { registerTool: (n, _config, handler) => (tools[n] = handler), registerPrompt() {} };
  registerTools(server, { client: {}, timeZone: "Europe/Lisbon", loadImport: async (key) => ({ records: stored[key] ?? [] }) });
  const res = await tools[name](args);
  assert.ok(!res.isError, res.content[0].text);
  return JSON.parse(res.content[0].text);
}

const range = { start_date: "2025-04-28", end_date: "2026-03-31" };

test("the training tools combine both sources", async () => {
  const mf = await parseExport(workbook(MACROFACTOR));
  const strong = await parseExport(STRONG);
  const stored = { "macrofactor-training": mf.training, "strong-training": strong.training, "macrofactor-days": mf.days };

  const log = await call("training_log", range, stored);
  assert.deepEqual(log.days.map((d) => [d.date, d.source, d.exercises.length]), [["2025-05-01", "strong", 3], ["2026-03-02", "macrofactor", 1], ["2026-03-04", "macrofactor", 1]]);
  assert.equal(log.last_imported_workout, "2026-03-04");

  const progress = await call("training_progress", { ...range, exercise: "press bench" }, stored);
  assert.deepEqual(progress.exercises, [{ exercise: "Bench Press (Barbell)", source: "strong", months: [{ month: "2025-05", days: 1, sets: 2, volume_kg: 805, heaviest_kg: 65, best_e1rm_kg: 76 }] }]);
  const unknown = await call("training_progress", { ...range, exercise: "squat" }, stored);
  assert.ok(unknown.known_exercises.includes("Leg Press"));

  // 2 and 4 March are in one week, the week before is empty and later weeks are not imported yet.
  const weekly = await call("training_weekly", { start_date: "2026-02-23", end_date: "2026-03-31" }, stored);
  assert.deepEqual(weekly.weeks.map((w) => [w.week, w.training_days, w.sets]), [["2026-02-23", 0, 0], ["2026-03-02", 2, 5]]);

  const days = await call("macrofactor_days", range, stored);
  assert.equal(days.averages.kcal, 2550);
});

test("the training tools say how to import when there is nothing yet", async () => {
  for (const name of ["training_log", "training_progress", "training_weekly", "macrofactor_days"]) {
    assert.match((await call(name, { ...range, exercise: "squat" })).note, /Open \/import/, name);
  }
});

// Turns MacroFactor (.xlsx or .csv) and Strong (.csv) exports into compact records.
// Runs in the browser, so the files themselves never leave the phone or computer.

const LB = 0.45359237;
const MILE = 1.609344;
const round = (n, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
const compact = (record) => Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined && v !== null && v !== ""));

// ---------- zip and xlsx ----------

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Returns read(path), which resolves to the text of one file in the zip. */
function openZip(buffer) {
  const view = new DataView(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("This is not a valid .xlsx file.");
  const files = new Map();
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i--) {
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameLength));
    files.set(name, { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), offset: view.getUint32(at + 42, true) });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return async (path) => {
    const file = files.get(path);
    if (!file) return "";
    const start = file.offset + 30 + view.getUint16(file.offset + 26, true) + view.getUint16(file.offset + 28, true);
    const bytes = new Uint8Array(buffer, start, file.size);
    return new TextDecoder().decode(file.method === 0 ? bytes : await inflate(bytes));
  };
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : ENTITIES[name] ?? all));
const attribute = (tag, name) => unescapeXml(tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? "");
const textOf = (xml) => unescapeXml([...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => m[1]).join(""));
const columnIndex = (ref) => [...ref.replace(/\d+/g, "")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** Sheets of a workbook as { name: rows of cell values }. */
export async function readXlsx(buffer) {
  const read = openZip(buffer);
  const shared = [...(await read("xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]));
  const targets = Object.fromEntries([...(await read("xl/_rels/workbook.xml.rels")).matchAll(/<Relationship\s[^>]*>/g)].map(([tag]) => [attribute(tag, "Id"), attribute(tag, "Target")]));
  const sheets = {};
  for (const [tag] of (await read("xl/workbook.xml")).matchAll(/<sheet\s[^>]*>/g)) {
    const target = targets[attribute(tag, "r:id")];
    const xml = await read(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    sheets[attribute(tag, "name")] = [...xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)].map(([, row]) => {
      const cells = [];
      for (const [, attrs, body] of row.matchAll(/<c(\s[^>]*[^/>])>([\s\S]*?)<\/c>/g)) {
        const type = attribute(attrs, "t");
        const value = body.match(/<v>([^<]*)<\/v>/)?.[1];
        const cell = type === "inlineStr" ? textOf(body) : value === undefined ? undefined : type === "s" ? shared[+value] : type === "str" ? unescapeXml(value) : Number(value);
        cells[columnIndex(attribute(attrs, "r"))] = cell;
      }
      return cells;
    });
  }
  return sheets;
}

/** Excel stores a day as the number of days since 1899-12-30. */
function toDate(value) {
  if (typeof value === "number") return new Date(Math.round((value - 25569) * 864e5)).toISOString().slice(0, 10);
  return String(value ?? "").match(/^\d{4}-\d{2}-\d{2}/)?.[0];
}

// ---------- MacroFactor ----------

const SUM = (a, b) => a + b;
const MAX = Math.max;
// "Best Set" values belong to the set with the most volume, which is not always the heaviest one.
const EXERCISE_SHEETS = {
  "Total Sets": ["sets", SUM],
  "Total Reps": ["reps", SUM],
  "Total Volume": ["volume_kg", SUM],
  "Heaviest Weight": ["heaviest_kg", MAX],
  "1-RM": ["e1rm_kg", MAX],
  "Best Set Volume": ["best_set_volume_kg", MAX],
  "Best Set Reps": ["best_set_reps", MAX],
  "Total Duration": ["duration_s", SUM],
  "Total Distance": ["distance_km", SUM],
};
const DAY_COLUMNS = {
  "Calories & Macros": { Calories: "kcal", Protein: "protein_g", Carbs: "carbs_g", Fat: "fat_g" },
  "Scale Weight": { Weight: "weight_kg", "Fat Percent": "body_fat_pct" },
  "Weight Trend": { "Trend Weight": "trend_weight_kg" },
  Expenditure: { Expenditure: "expenditure_kcal" },
};

/** "Leg Press (kg)" -> { name: "Leg Press", factor to metric }. */
function parseHeader(header) {
  const [, name, unit] = String(header ?? "").match(/^(.*?)(?:\s*\(([^()]*)\))?$/);
  return { name: name.trim(), factor: /^lbs?$/.test(unit) ? LB : /^mi/.test(unit) ? MILE : 1 };
}

function* cellsOf(rows = []) {
  const headers = (rows[0] || []).map(parseHeader);
  for (const row of rows.slice(1)) {
    const date = toDate(row[0]);
    if (!date) continue;
    for (let i = 1; i < headers.length; i++) {
      if (headers[i] && typeof row[i] === "number") yield { date, name: headers[i].name, value: row[i] * headers[i].factor };
    }
  }
}

export function parseMacroFactor(sheets) {
  const exercises = new Map();
  for (const [sheet, [field, merge]] of Object.entries(EXERCISE_SHEETS)) {
    for (const { date, name, value } of cellsOf(sheets[`Exercises - ${sheet}`])) {
      const key = `${date}|${name}`;
      if (!exercises.has(key)) exercises.set(key, { date, exercise: name });
      const record = exercises.get(key);
      record[field] = record[field] === undefined ? value : merge(record[field], value);
    }
  }
  const training = [...exercises.values()].map(({ best_set_volume_kg: volume, best_set_reps: reps, ...record }) => {
    for (const key in record) if (typeof record[key] === "number") record[key] = round(record[key]);
    return compact({ ...record, best_set: volume && reps ? `${round(volume / reps)}x${reps}` : undefined });
  });

  const days = new Map();
  for (const [sheet, columns] of Object.entries(DAY_COLUMNS)) {
    for (const { date, name, value } of cellsOf(sheets[sheet])) {
      if (!columns[name]) continue;
      if (!days.has(date)) days.set(date, { date });
      days.get(date)[columns[name]] = round(value);
    }
  }
  // After the last food log, MacroFactor only repeats its last expenditure estimate.
  const list = [...days.values()].sort(byDate);
  const lastLogged = list.findLast((d) => d.kcal !== undefined)?.date ?? "";
  for (const day of list) if (day.date > lastLogged) delete day.expenditure_kcal;

  return { training: training.sort(byDate), days: list.filter((d) => Object.keys(d).length > 1) };
}

// ---------- CSV ----------

export function readCsv(text) {
  const delimiter = text.slice(0, text.indexOf("\n")).includes(";") ? ";" : ",";
  const rows = [[]];
  let field = "";
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === delimiter || c === "\n") {
      rows.at(-1).push(field);
      field = "";
      if (c === "\n") rows.push([]);
    } else if (c !== "\r") field += c;
  }
  rows.at(-1).push(field);
  return rows.filter((row) => row.length > 1);
}

// ---------- single sets (Strong, and MacroFactor's Workout Log) ----------

const e1rm = (kg, reps) => (reps === 1 ? kg : kg * (1 + reps / 30)); // Epley

const text = (cell) => String(cell ?? "").trim() || undefined;

/** Seconds, h:mm:ss, or the fraction of a day that Excel uses for a duration. */
function seconds(cell) {
  if (typeof cell === "number") return Math.round(cell < 1 ? cell * 86400 : cell);
  return String(cell ?? "").split(":").reduce((total, part) => total * 60 + (Number(part.replace(",", ".")) || 0), 0);
}

const value = (row, i) => {
  const cell = i < 0 ? undefined : text(row[i]);
  return cell === undefined ? undefined : Number(cell.replace(",", "."));
};

/** One record per day and exercise, with its sets in set_list. */
function groupSets([header, ...rows]) {
  const column = (pattern) => header.findIndex((h) => pattern.test(h));
  const at = {
    date: column(/^Date$/), workout: column(/^Workout( Name)?$/), exercise: column(/^Exercise( Name)?$/), set: column(/^Set( Order)?$/),
    type: column(/^Set Type$/), weight: column(/^Weight/), reps: column(/^Reps$/), rpe: column(/^RPE$/), rir: column(/^RIR$/),
    distance: column(/^Distance/), longDistance: column(/^Distance long/), seconds: column(/^(Duration( \(s\))?|Seconds)$/), notes: column(/^(Exercise )?Notes$/),
    base: column(/^Exercise Base Weight/), workoutSeconds: column(/^Workout Duration$/),
  };
  if (at.date < 0 || at.exercise < 0 || at.reps < 0) throw new Error("This file is neither a Strong export nor a MacroFactor Workout Log.");
  const unit = (i, pattern, factor) => (pattern.test(header[i]) ? factor : 1);
  const weightFactor = unit(at.weight, /lb/i, LB);
  const km = (row, i) => (value(row, i) ?? 0) * (/\(m\)|meters/i.test(header[i]) ? 0.001 : /\(mi|miles/i.test(header[i]) ? MILE : /\((ft|feet)\)/i.test(header[i]) ? 0.0003048 : /\((yd|yards)\)/i.test(header[i]) ? 0.0009144 : 1);

  const records = new Map();
  for (const row of rows) {
    if (/rest/i.test(row[at.set])) continue; // rest timers have their own rows in some versions
    const date = toDate(row[at.date]);
    const exercise = text(row[at.exercise]);
    if (!date || !exercise) continue;
    const key = `${date}|${exercise}`;
    if (!records.has(key)) {
      const base = value(row, at.base);
      const workoutSeconds = seconds(row[at.workoutSeconds]);
      records.set(key, {
        date, exercise, workout: text(row[at.workout]), sets: [], notes: text(row[at.notes]),
        base_weight_kg: base ? round(base * unit(at.base, /lb/i, LB)) : undefined,
        workout_min: workoutSeconds ? Math.round(workoutSeconds / 60) : undefined,
      });
    }
    const type = text(row[at.type])?.replace(/ set$/i, "").toLowerCase();
    const rir = text(row[at.rir]);
    records.get(key).sets.push({
      kg: round((value(row, at.weight) ?? 0) * weightFactor),
      reps: value(row, at.reps) || 0,
      rpe: value(row, at.rpe),
      warmup: /^warm/.test(type),
      detail: [type === "standard" ? undefined : type, rir && `${rir} RIR`].filter(Boolean).join(", "),
      km: km(row, at.distance) + (at.longDistance === at.distance ? 0 : km(row, at.longDistance)),
      seconds: seconds(row[at.seconds]),
    });
  }

  const list = [...records.values()].map(({ sets: all, ...record }) => {
    const sets = all.filter((s) => !s.warmup); // warm-ups are listed but not counted
    const lifted = sets.filter((s) => s.reps > 0);
    const total = (key) => sets.reduce((sum, s) => sum + s[key], 0);
    const loaded = lifted.filter((s) => s.kg > 0);
    const best = loaded.reduce((a, b) => (b.kg * b.reps > (a ? a.kg * a.reps : 0) ? b : a), undefined);
    return compact({
      ...record,
      sets: sets.length,
      warmup_sets: all.length - sets.length || undefined,
      reps: total("reps") || undefined,
      volume_kg: round(lifted.reduce((sum, s) => sum + s.kg * s.reps, 0)) || undefined,
      heaviest_kg: loaded.length ? Math.max(...loaded.map((s) => s.kg)) : undefined,
      e1rm_kg: loaded.some((s) => s.reps <= 12) ? round(Math.max(...loaded.filter((s) => s.reps <= 12).map((s) => e1rm(s.kg, s.reps)))) : undefined,
      best_set: best ? `${best.kg}x${best.reps}` : undefined,
      set_list: all.filter((s) => s.reps > 0).map((s) => `${s.kg}x${s.reps}${s.rpe ? `@${s.rpe}` : ""}${s.detail && ` (${s.detail})`}`).join(", "),
      duration_s: total("seconds") || undefined,
      distance_km: round(total("km")) || undefined,
    });
  });
  return list.sort(byDate);
}

// Known from other projects that read this export, such as github.com/joshuawyadao/MacroFactor-Workout-Bridge.
const isWorkoutLog = (header) => ["Date", "Exercise", "Set Type", "Reps"].every((name) => header.includes(name));

/** The Workout Log table of a workbook, which can stand below a title or beside other sheets. */
function findWorkoutLog(sheets) {
  for (const rows of Object.values(sheets)) {
    const start = rows.findIndex(isWorkoutLog);
    if (start >= 0) return rows.slice(start);
  }
}

// ---------- both ----------

const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/**
 * training: per day and exercise. sets: the same with every set, from MacroFactor's Workout Log; kept
 * apart so that a later Quick Export, which only has totals, cannot overwrite it. days: daily values.
 */
export async function parseExport(buffer) {
  const result = { source: "macrofactor", training: [], sets: [], days: [] };
  if (new DataView(buffer).getUint16(0, false) === 0x504b) {
    const sheets = await readXlsx(buffer);
    const log = findWorkoutLog(sheets);
    Object.assign(result, parseMacroFactor(sheets), log && { sets: groupSets(log) });
  } else {
    const rows = readCsv(new TextDecoder().decode(buffer));
    if (isWorkoutLog(rows[0] ?? [])) result.sets = groupSets(rows);
    else Object.assign(result, { source: "strong", training: groupSets(rows.length ? rows : [[]]) });
  }
  if (!result.training.length && !result.sets.length && !result.days.length) throw new Error("No workouts or daily data found in this file.");
  return result;
}

/** Workouts: the new file replaces everything in the dates it covers, so edits and deletions carry over. */
export function mergeTraining(old, added) {
  if (!added.length) return old;
  const [first, last] = [added[0].date, added.at(-1).date];
  return [...old.filter((r) => r.date < first || r.date > last), ...added].sort(byDate);
}

/** Daily values: the new file wins, field by field. */
export function mergeDays(old, added) {
  const days = new Map(old.map((d) => [d.date, d]));
  for (const day of added) days.set(day.date, { ...days.get(day.date), ...day });
  return [...days.values()].sort(byDate);
}

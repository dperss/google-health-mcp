// Tools over imported MacroFactor and Strong history. Google Health has no exercises, weights or
// reps, and neither app has an API, so this data comes from export files (see src/remote/import.js).

import { z } from "zod";
import { addDays } from "./dates.js";
import { average, round } from "./format.js";

const MAX_RECORDS = 400;
const NOTE =
  "Records with set_list have every set as weight (kg) x reps, with RPE or RIR if logged; warm-ups are listed there but not counted in the totals. " +
  "Records without it come from MacroFactor's Quick Export, which has daily totals only. best_set is the set with the most volume. base_weight_kg is the machine's own weight, not added to the other figures. " +
  "e1rm_kg is Epley for records with set_list and MacroFactor's own estimate for the others, so do not read a small jump between the two kinds as progress.";

const monday = (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
const groupBy = (list, key) => {
  const groups = new Map();
  for (const item of list) {
    if (!groups.has(key(item))) groups.set(key(item), []);
    groups.get(key(item)).push(item);
  }
  return groups;
};
const sum = (list, key) => round(list.reduce((total, x) => total + (x[key] || 0), 0), 1);
const highest = (list, key) => {
  const values = list.map((x) => x[key]).filter((v) => typeof v === "number");
  return values.length ? Math.max(...values) : undefined;
};
const plain = (text) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Exercises whose name contains every word of the query. */
const matches = (exercise, query) => plain(query).split(/\s+/).every((word) => plain(exercise).includes(word));

/** @param load async (name) => { imported_at, records } for "macrofactor-training", "macrofactor-sets", "strong-training" or "macrofactor-days" */
export function registerTrainingTools(rangeTool, load) {
  async function training(s, e, exercise) {
    const [strong, sets, totals] = await Promise.all(["strong-training", "macrofactor-sets", "macrofactor-training"].map(async (name) => (await load(name)).records));
    const detailed = new Set(sets.map((r) => r.date)); // on these days the totals would count everything twice
    const macrofactor = [...sets, ...totals.filter((r) => !detailed.has(r.date))];
    const all = [...strong.map((r) => ({ ...r, source: "strong" })), ...macrofactor.map((r) => ({ ...r, source: "macrofactor" }))].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const inRange = all.filter((r) => r.date >= s && r.date <= e);
    return {
      last_imported_workout: all.at(-1)?.date ?? null,
      records: exercise ? inRange.filter((r) => matches(r.exercise, exercise)) : inRange,
      names: () => [...groupBy(inRange, (r) => r.exercise)].sort((a, b) => b[1].length - a[1].length).map(([name]) => name),
    };
  }
  const nothing = (last) => (last ? undefined : "Nothing imported yet. Open /import on this server and choose a MacroFactor or Strong export.");

  rangeTool(
    "training_log",
    "Gym workouts from imported MacroFactor and Strong exports: per day and exercise the sets, reps, volume, heaviest weight and best set, and every single set if the export has them. Use this for weights and reps; health_workouts only has duration and heart rate. Data is as recent as the last import (last_imported_workout).",
    { defaultDays: 14, maxDays: 7300, exercise: z.string().optional().describe("Only exercises whose name contains these words, e.g. 'bench press'.") },
    async (s, e, { exercise }) => {
      const { records, last_imported_workout } = await training(s, e, exercise);
      const kept = records.slice(-MAX_RECORDS);
      const days = [...groupBy(kept, (r) => r.date)].map(([date, list]) => ({
        date,
        source: list[0].source,
        workout: list[0].workout,
        workout_min: list[0].workout_min,
        exercises: list.map(({ date: _date, source: _source, workout: _workout, workout_min: _min, ...r }) => r),
      }));
      return { last_imported_workout, days, truncated: records.length > kept.length ? `Only the latest ${MAX_RECORDS} records. Use a shorter range or training_progress.` : undefined, note: nothing(last_imported_workout) ?? NOTE };
    },
  );

  rangeTool(
    "training_progress",
    "Strength progress per month for exercises from imported MacroFactor and Strong exports: best estimated 1RM, heaviest weight, sets and volume. Names differ between the two apps, so try a short query such as 'bench' or 'lat pulldown'.",
    { defaultDays: 365, maxDays: 7300, exercise: z.string().min(2).describe("Words in the exercise name.") },
    async (s, e, { exercise }) => {
      const { records, last_imported_workout, names } = await training(s, e, exercise);
      if (!records.length) return { last_imported_workout, exercises: [], known_exercises: names(), note: nothing(last_imported_workout) ?? "No exercise matches. Pick a name from known_exercises." };
      return {
        last_imported_workout,
        exercises: [...groupBy(records, (r) => `${r.source}|${r.exercise}`).values()].map((list) => ({
          exercise: list[0].exercise,
          source: list[0].source,
          months: [...groupBy(list, (r) => r.date.slice(0, 7))].map(([month, m]) => ({
            month,
            days: m.length,
            sets: sum(m, "sets"),
            volume_kg: sum(m, "volume_kg"),
            heaviest_kg: highest(m, "heaviest_kg"),
            best_e1rm_kg: highest(m, "e1rm_kg"),
          })),
        })),
        note: NOTE,
      };
    },
  );

  rangeTool(
    "training_weekly",
    "Training consistency and load per week (Monday to Sunday) from imported MacroFactor and Strong exports: training days, sets and volume. Weeks without training are listed with zeros.",
    { defaultDays: 84, maxDays: 1100 },
    async (s, e) => {
      const { records, last_imported_workout } = await training(s, e);
      const byWeek = groupBy(records, (r) => monday(r.date));
      const weeks = [];
      const until = last_imported_workout && last_imported_workout < e ? last_imported_workout : e;
      for (let week = monday(s); last_imported_workout && week <= until; week = addDays(week, 7)) {
        const list = byWeek.get(week) || [];
        weeks.push({ week, training_days: new Set(list.map((r) => r.date)).size, sets: sum(list, "sets"), volume_kg: sum(list, "volume_kg") });
      }
      return {
        last_imported_workout,
        weeks,
        average_training_days: weeks.length ? round(average(weeks.map((w) => w.training_days)), 1) : undefined,
        note: nothing(last_imported_workout) ?? "The first and last week can be partial. Weeks after the last imported workout are left out, because they may just not be imported yet.",
      };
    },
  );

  rangeTool(
    "macrofactor_days",
    "Daily MacroFactor values from imported exports: calories, macros, scale weight, trend weight and estimated energy expenditure. Use for long history, trend weight and expenditure; health_nutrition_and_hydration and health_body are more up to date. Very low calorie days are often incomplete logs.",
    { defaultDays: 30 },
    async (s, e) => {
      const { records } = await load("macrofactor-days");
      const days = records.filter((d) => d.date >= s && d.date <= e);
      const mean = (key) => {
        const values = days.map((d) => d[key]).filter((v) => typeof v === "number");
        return values.length ? round(average(values), 0) : undefined;
      };
      const last = records.at(-1)?.date ?? null;
      return {
        last_imported_day: last,
        days,
        averages: { kcal: mean("kcal"), protein_g: mean("protein_g"), carbs_g: mean("carbs_g"), fat_g: mean("fat_g"), expenditure_kcal: mean("expenditure_kcal") },
        note: nothing(last),
      };
    },
  );
}

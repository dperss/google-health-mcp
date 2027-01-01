// Tool over Health Connect records sent by the person's phone (see src/remote/health-connect.js).

import { z } from "zod";
import { addDays, localMidnightIso, localTime } from "./dates.js";
import { average, round } from "./format.js";

const MAX_RECORDS = 300;
const TIMES = ["time", "start_time", "end_time", "session_end_time"];

const readable = (record) => {
  const copy = { ...record };
  for (const key of TIMES) if (copy[key]) copy[key] = localTime(copy[key]);
  return copy;
};

/** @param store async () => { summary(), list(type, from, until, limit) } */
export function registerHealthConnectTool(rangeTool, store) {
  rangeTool(
    "health_connect_records",
    "Records from Health Connect on the person's Android phone, for what the other tools do not have: blood pressure (data_type blood_pressure) above all, and types or apps missing from Google Health. Call it without data_type first to see which types, apps and dates there are.",
    { defaultDays: 30, maxDays: 7300, data_type: z.string().optional().describe("A type from the overview, e.g. blood_pressure, exercise, weight, nutrition.") },
    async (s, e, { data_type }) => {
      const records = await store();
      const overview = (await records.summary()).map(({ first, last, ...row }) => ({ ...row, first: localTime(new Date(first)), last: localTime(new Date(last)) }));
      if (!overview.length) return { available: [], note: "Nothing received from the phone yet. Open /import on this server on the phone and follow the Health Connect steps." };
      if (!data_type) return { available: overview, note: "This overview covers all dates, not only the range." };

      const found = await records.list(data_type, Date.parse(localMidnightIso(s)), Date.parse(localMidnightIso(addDays(e, 1))), MAX_RECORDS + 1);
      const kept = found.slice(-MAX_RECORDS);
      const mean = (key) => (kept.length ? round(average(kept.map((r) => r[key])), 0) : undefined);
      return {
        records: kept.map(readable),
        averages: data_type === "blood_pressure" && kept.length ? { systolic: mean("systolic"), diastolic: mean("diastolic"), readings: kept.length } : undefined,
        available: kept.length ? undefined : overview,
        truncated: found.length > kept.length ? `Only the latest ${MAX_RECORDS} records. Use a shorter range.` : undefined,
      };
    },
  );
}

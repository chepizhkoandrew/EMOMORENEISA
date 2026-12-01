// Voice latency report: count, p50, p95 per feature / source / metric,
// overall and per day (Supabase `voice_latency_report`).
//
//   railway run node scripts/latency-report.mjs [--days 30] [--daily] [--exclude <user-uuid>,…]
//   node scripts/latency-report.mjs --file /path/latency.jsonl   (local test log, no DB)
//
// Reads SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from the environment.

import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const days = Number(opt("days", 30));
const daily = args.includes("--daily");
const exclude = (opt("exclude", "") || "").split(",").filter(Boolean);
const file = opt("file", null);

function pct(sorted, p) {
  // Same as Postgres percentile_cont (linear interpolation).
  if (!sorted.length) return null;
  const x = (sorted.length - 1) * p;
  const lo = Math.floor(x), hi = Math.ceil(x);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (x - lo));
}

async function fromDb() {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) { console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY"); process.exit(1); }
  const sb = createClient(url, key, { auth: { persistSession: false } });
  const { data, error } = await sb.rpc("voice_latency_report", { days, exclude_users: exclude });
  if (error) { console.error(error.message); process.exit(1); }
  return data;
}

function fromFile(path) {
  const groups = new Map();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (r.user_id && exclude.includes(r.user_id)) continue;
    const k = `${r.feature}\t${r.source}\t${r.metric}`;
    (groups.get(k) || groups.set(k, []).get(k)).push(r.ms);
  }
  return [...groups].map(([k, v]) => {
    const [feature, source, metric] = k.split("\t");
    v.sort((a, b) => a - b);
    return { feature, source, metric, day: null, n: v.length, p50_ms: pct(v, 0.5), p95_ms: pct(v, 0.95) };
  }).sort((a, b) => `${a.feature}${a.source}${a.metric}`.localeCompare(`${b.feature}${b.source}${b.metric}`));
}

const rows = file ? fromFile(file) : await fromDb();
const shown = rows.filter((r) => daily || r.day === null);
if (!shown.length) { console.log("No latency samples yet."); process.exit(0); }
const pad = (s, n) => String(s ?? "").padEnd(n);
const lpad = (s, n) => String(s ?? "-").padStart(n);
console.log(`${pad("feature", 10)} ${pad("source", 7)} ${pad("metric", 27)} ${pad("day", 10)} ${lpad("n", 6)} ${lpad("p50 ms", 8)} ${lpad("p95 ms", 8)}`);
for (const r of shown) {
  console.log(`${pad(r.feature, 10)} ${pad(r.source, 7)} ${pad(r.metric, 27)} ${pad(r.day ?? "all", 10)} ${lpad(r.n, 6)} ${lpad(r.p50_ms, 8)} ${lpad(r.p95_ms, 8)}`);
}

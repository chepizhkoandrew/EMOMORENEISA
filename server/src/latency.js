// Voice latency measurement: per-turn / per-request timings, written to the
// Supabase `voice_latency` table (one row per metric sample, milliseconds).
// Numbers only: no audio, no transcript text.
//
// Rows are buffered in memory and inserted in batches (every 20 s, or at
// 500 rows; a Live Call flushes its whole batch when it ends), so the hot
// path costs one array push. A crash or redeploy can lose the last unflushed
// batch — acceptable for metrics.
//
// LATENCY_LOG_FILE=/path.jsonl also appends every row there (local testing).

import { appendFile } from "node:fs/promises";
import { config } from "./config.js";
import { supabase } from "./supabase.js";

const FLUSH_MS = 20_000;
const FLUSH_ROWS = 500;
let buffer = [];
let timer = null;

/// rows: [{ feature, source, metric, ms, sessionId?, userId?, turn?, meta? }]
export function recordLatency(rows) {
  if (!config.latency.enabled || !rows?.length) return;
  for (const r of rows) {
    if (!Number.isFinite(r.ms)) continue;
    buffer.push({
      feature: r.feature,
      source: r.source || "server",
      metric: r.metric,
      ms: Math.round(r.ms),
      session_id: r.sessionId || null,
      user_id: r.userId || null,
      turn: Number.isInteger(r.turn) ? r.turn : null,
      meta: r.meta || {}
    });
  }
  if (buffer.length >= FLUSH_ROWS) flushLatency();
  else if (!timer) timer = setTimeout(flushLatency, FLUSH_MS);
}

export async function flushLatency() {
  clearTimeout(timer);
  timer = null;
  if (!buffer.length) return;
  const rows = buffer;
  buffer = [];
  if (config.latency.logFile) {
    await appendFile(config.latency.logFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n").catch(() => {});
  }
  const sb = supabase();
  if (!sb) return;
  try {
    const { error } = await sb.from("voice_latency").insert(rows);
    if (error) console.warn("[latency] insert:", error.message);
  } catch (e) {
    console.warn("[latency] insert:", e.message);
  }
}

// Express middleware: whole-request server time for the legacy voice
// endpoints (includes auth + wallet debit, i.e. what the phone waits for
// minus the network).
export function timeRequest(feature) {
  return (req, res, next) => {
    const t0 = performance.now();
    res.on("finish", () => {
      // Successful requests only: a 401/402 answers instantly and would
      // flatter the percentiles.
      if (res.statusCode >= 400) return;
      recordLatency([{ feature, metric: "server_total", ms: performance.now() - t0,
        userId: req.user?.id, meta: { status: res.statusCode } }]);
    });
    next();
  };
}

// ---- speech-end detection on raw PCM16 (Live Call relay) ----

/// Scans 16-bit little-endian mono PCM in 10 ms windows and returns the
/// offset (ms from the start of the chunk) where the last window above the
/// RMS threshold ends, plus how many ms were voiced. Null offset = silence.
/// The phone runs voice processing (noise suppression), so silence is near 0.
export function voicedSpan(buf, sampleRate = 16_000, threshold = config.latency.vadRms) {
  const win = Math.max(1, Math.round(sampleRate / 100));
  const samples = Math.floor(buf.length / 2);
  let lastEnd = null;
  let voicedMs = 0;
  const thr2 = threshold * threshold * 32768 * 32768;
  for (let start = 0; start < samples; start += win) {
    const end = Math.min(samples, start + win);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const s = buf.readInt16LE(i * 2);
      sum += s * s;
    }
    if (sum / (end - start) > thr2) {
      lastEnd = (end / sampleRate) * 1000;
      voicedMs += ((end - start) / sampleRate) * 1000;
    }
  }
  return { lastEnd, voicedMs, durationMs: (samples / sampleRate) * 1000 };
}

export function sampleRateOf(mimeType) {
  const m = /rate=(\d+)/.exec(mimeType || "");
  return m ? Number(m[1]) : 16_000;
}

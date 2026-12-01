// Local end-to-end latency check for the Live Call relay.
//
// Runs the real LiveSession relay code against Gemini Live on Vertex, behind a
// local WebSocket server, with a fake phone that streams synthetic Spanish
// speech (macOS `say`) in real time, 100 ms PCM chunks, then silence — like
// the app does. No HTTP / wallet / Supabase: run it with Supabase disabled so
// nothing is written to production; latency rows go to LATENCY_LOG_FILE.
//
//   railway run env SUPABASE_URL= SUPABASE_SERVICE_ROLE_KEY= \
//     LATENCY_LOG_FILE=/tmp/latency.jsonl LATENCY_PING_SECONDS=3 \
//     node test/live-latency-local.mjs
//   node scripts/latency-report.mjs --file /tmp/latency.jsonl
//
// Keep the call under 60 s: the relay bills (and here would fail) minute 2.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import ffmpegPath from "ffmpeg-static";
import { LiveSession, buildSetup } from "../src/live.js";
import { voicedSpan } from "../src/latency.js";

const PHRASES = [
  "Hola. Este fin de semana fui a la playa con mis amigos.",
  "Comimos paella y luego paseamos por el puerto.",
  "Sí, me gustó mucho. ¿Y tú qué hiciste?",
  "Vale. El sábado que viene quiero ir a la montaña."
];
const CHUNK_MS = 100;
const RATE = 16_000;
const CHUNK_BYTES = (RATE * CHUNK_MS / 1000) * 2;

function speechPcm(text) {
  const dir = mkdtempSync(join(tmpdir(), "latency-say-"));
  const aiff = join(dir, "s.aiff"), raw = join(dir, "s.raw");
  execFileSync("say", ["-v", "Monica", "-o", aiff, text]);
  execFileSync(ffmpegPath, ["-loglevel", "error", "-i", aiff, "-ar", String(RATE), "-ac", "1", "-f", "s16le", raw]);
  return readFileSync(raw);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Synthesise every phrase up front: `say` + ffmpeg block the event loop and
// would skew the fake phone's real-time pacing mid-call.
const SPEECH = PHRASES.map(speechPcm);

// --- local relay ---
const setup = buildSetup({ topic: "el fin de semana", stage: "intermediate", appLanguage: "en" });
const session = new LiveSession({ id: crypto.randomUUID(), userId: null, setup, topic: "el fin de semana", stage: "intermediate" });
const server = http.createServer();
const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => session.attach(ws));
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

// --- fake phone ---
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
const t0 = performance.now();
let ready = false, tutorTurnOpen = false, turnDone = false, lastSpeechEnd = 0, openingAt = 0, turn = 0;
const results = [];
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.setupComplete) { ready = true; return; }
  const sc = msg.serverContent;
  if (!sc) return;
  const hasAudio = (sc.modelTurn?.parts || []).some((p) => p.inlineData?.data);
  if (hasAudio && !tutorTurnOpen) {
    tutorTurnOpen = true;
    turn += 1;
    const now = performance.now();
    const ms = {};
    if (lastSpeechEnd) ms.mic_end_to_first_byte = now - lastSpeechEnd;
    else if (openingAt) ms.opening_first_byte = now - openingAt;
    results.push({ turn, ...ms });
    ws.send(JSON.stringify({ clientLatency: { turn, ms, route: "fake" } }));
    lastSpeechEnd = 0; openingAt = 0;
  }
  if (sc.interrupted || sc.turnComplete) { tutorTurnOpen = false; turnDone = true; }
});
await new Promise((r) => ws.on("open", r));
while (!ready) await sleep(20);
console.log(`setupComplete after ${Math.round(performance.now() - t0)} ms`);

ws.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text: "(La llamada acaba de empezar. Saluda y abre la conversación.)" }] }], turnComplete: true } }));
openingAt = performance.now();

const silence = Buffer.alloc(CHUNK_BYTES);
let next = performance.now();
async function sendChunk(buf) {
  ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${RATE}`, data: buf.toString("base64") } } }));
  next += CHUNK_MS;
  await sleep(Math.max(0, next - performance.now()));
}
async function silenceUntil(cond, maxMs) {
  const end = performance.now() + maxMs;
  while (!cond() && performance.now() < end) await sendChunk(silence);
}

// Let the opening greeting finish, plus a beat of "listening".
await silenceUntil(() => turnDone, 15_000);
await silenceUntil(() => false, 1500);
for (const pcm of SPEECH) {
  if (performance.now() - t0 > 45_000) break;
  turnDone = false;
  const speechStart = next;
  for (let o = 0; o < pcm.length; o += CHUNK_BYTES) {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    pcm.copy(chunk, 0, o, Math.min(pcm.length, o + CHUNK_BYTES));
    await sendChunk(chunk);
  }
  lastSpeechEnd = speechStart + voicedSpan(pcm).lastEnd; // real end of speech, same pacing
  await silenceUntil(() => turnDone, 12_000);
  await silenceUntil(() => false, 1500);
}

ws.close(1000);
await sleep(1500);
console.log("fake-phone turns:", JSON.stringify(results.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v)])))));
server.close();
process.exit(0);

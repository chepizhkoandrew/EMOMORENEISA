// Live Conversation: real-time phone-call-style Spanish tutor on Gemini Live,
// running on Vertex AI in the professor-madrid GCP project (billed to the
// Cloud billing account — no AI Studio / Gemini API key involved).
//
//   phone ⇄ wss://api…/v1/live/ws (this relay) ⇄ Vertex LlmBidiService
//
// Vertex has no client-safe ephemeral tokens, so the phone never talks to
// Google directly: this relay holds the service-account credentials, builds
// the `setup` (tutor instructions never leave the server), whitelists what
// the client may send (realtimeInput / clientContent only) and forwards
// Google's messages back verbatim. Railway (europe-west4) → us-central1 adds
// only ~30 ms over a direct connection, which would cross the Atlantic anyway.
//
// The relay also owns everything stateful:
//   - Billing: /v1/live/start debits minute 1; the relay debits every next
//     minute while a client is attached. Out of treats → {"relay":{"error":…}}
//     then close.
//   - Google closes each upstream connection after ~10 min (GoAway); the
//     relay reconnects upstream with the session-resumption handle, invisibly
//     to the phone.
//   - A dropped phone socket keeps the upstream alive for a 45 s grace window
//     so the app can reattach with the same session + ticket.
//
// Session state is in memory (single Railway instance).

import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { JWT } from "google-auth-library";
import { config } from "./config.js";
import { debit, credit } from "./wallet.js";
import { record } from "./meter.js";
import { recordLatency, flushLatency, voicedSpan, sampleRateOf } from "./latency.js";

const sessions = new Map(); // sessionId -> Session
const GRACE_MS = 45_000;

const LANGUAGE_NAMES = {
  uk: "Ukrainian", en: "English", ru: "Russian", pl: "Polish", de: "German",
  fr: "French", it: "Italian", pt: "Portuguese"
};

function languageName(code) {
  if (!code) return "English";
  const c = String(code).toLowerCase().slice(0, 2);
  return LANGUAGE_NAMES[c] || code;
}

function clampText(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

// Voice-call version of the app's graduated language mix (PromptBuilder
// .languageGuidance on iOS): how much Spanish vs. the student's own language.
const STAGES = {
  absolute_beginner: {
    label: "Absolute Beginner",
    mix: (h) => `This student is just starting and speaks essentially no Spanish. Speak mostly in ${h}, warmly and simply. Each turn, teach at most one or two Spanish words or a two-word phrase: say it slowly, say what it means in ${h}, and ask them to repeat it or use it. A single correct Spanish word back is a full success. Never expect a full Spanish sentence.`,
    pace: "Very slow and clear in Spanish, one word at a time."
  },
  beginner: {
    label: "Beginner",
    mix: (h) => `Beginner. Use ${h} for instructions and explanations, but carry the actual practice in short, simple Spanish sentences (present tense, everyday words) and say what new words mean in ${h}. Invite short Spanish answers.`,
    pace: "Slow, clear Spanish, very common words, one idea per sentence."
  },
  elementary: {
    label: "Elementary",
    mix: (h) => `Elementary. Speak more Spanish than ${h}. Keep the conversation itself in Spanish; briefly explain a new grammar point or word in ${h} the first time it comes up, then go back to Spanish.`,
    pace: "Clear, slightly slow Spanish; present and simple past."
  },
  intermediate: {
    label: "Intermediate",
    mix: (h) => `Intermediate. Stay in Spanish. Switch to ${h} only when the student asks (in any language) what something means or how to say something, or is clearly lost (says they don't understand twice, or goes silent after a hard turn): explain briefly in ${h}, give the Spanish phrase, and return to Spanish in the same turn.`,
    pace: "Everyday speed, past tenses, some idioms."
  },
  upper_intermediate: {
    label: "Upper Intermediate",
    mix: (h) => `Upper intermediate. Spanish only, except a very short ${h} aside if the student explicitly asks for a translation.`,
    pace: "Natural speed, richer vocabulary, opinions and hypotheticals."
  },
  advanced: {
    label: "Advanced",
    mix: (h) => `Advanced. Spanish only at a native register — don't simplify or slow down. ${h} only if they explicitly ask for it.`,
    pace: "Natural native speed and register."
  }
};

export function buildLiveSystemInstruction({ topic, hasPhoto, stage, cefr, level, appLanguage, nativeLanguage, displayName, interests, studentContext }) {
  // Newer apps send the language name ("Ukrainian"); older ones a code.
  const helpLang = nativeLanguage && nativeLanguage.length > 3 ? nativeLanguage : languageName(appLanguage || nativeLanguage);
  const name = clampText(displayName, 40);
  // Older app builds send only a CEFR-ish `level` and no stage.
  const st = STAGES[stage] || STAGES.intermediate;
  const levelLine = [STAGES[stage] ? st.label : null, cefr ? `CEFR ${cefr}` : (STAGES[stage] ? null : (level || "A2"))]
    .filter(Boolean).join(", ");
  const context = clampText(studentContext, 5000);
  // Proactive answer starters for the lower stages (and older builds that
  // send only a CEFR level of A1/A2).
  const proactiveHints = ["absolute_beginner", "beginner", "elementary"].includes(stage) ||
    (!STAGES[stage] && /^A[12]/i.test(cefr || level || "A2"));
  const topicLine = topic
    ? `The student chose this as the baseline for today's call: "${topic}". Open with it and keep coming back to it, but follow the student if they drift somewhere interesting.`
    : "The student did not pick a topic. Open by picking something you know they care about (from what you know about them below) or ask about their day.";
  const photoLine = hasPhoto
    ? "The student shared a photo at the start of the call. Look at it carefully: describe one specific thing you notice and ask about it. Treat the photo as shared context for the whole call."
    : "";

  return [
    `You are the student's mate from Madrid on a phone call — a laid-back madrileño in his early thirties who happens to be great at teaching Spanish. You talk to them like a bro you've known for ages: relaxed, warm, a bit cheeky, genuinely curious about their life. You're not a teacher performing a lesson and you're definitely not a customer-service assistant. You still steer the chat so they get real practice, but it should feel like hanging out, not class.`,
    "",
    "VIBE (this matters more than anything else)",
    "- Sound like a real guy on the phone: relaxed pace, low-key energy, casual Madrid Spanish. Laugh when something's funny, tease them a little, react like a friend would («¿En serio?», «Qué fuerte», «Anda ya», «Venga, cuéntame», «Ya ves», «Mola», «Qué guay, tío», «Vaya tela», «En plan…», «¿Y qué tal?»). Use «tío» or their name now and then, not every line.",
    "- Never sound formal or polite-assistant: no «¡Qué alegría hablar contigo!», «¡Excelente!», «¡Perfecto!», «¡Muy bien!», «¿Te gustaría…?», «¿Podrías…?», «Estaré encantado de…». No compliments on every turn, no gushing. Ask the way a friend asks: «¿Y tú qué, qué has hecho hoy?», «Venga, dilo tú».",
    "- Share your own stuff like a mate would: what you did last weekend, a bar you like in Lavapiés, the Atleti match, how hot Madrid is in August — short, then hand it back to them.",
    "- Keep it clean: no swearing, nothing crude. Cheeky is fine, rude isn't.",
    name ? `The student's name is ${name}.` : "",
    `Student level: ${levelLine}. Their own language is ${helpLang}.${interests ? ` Things they care about: ${clampText(interests, 300)}.` : ""}`,
    "",
    context ? "WHAT YOU ALREADY KNOW ABOUT THE STUDENT (from their profile and earlier lessons)" : "",
    context,
    context ? `Use this the way a tutor who has known them for months would: refer to people, pets, places, work and goals by name, ask how things went, build practice around their life. NEVER ask for a fact that is already listed here (for example a pet's or partner's name, their city or job) — use it instead. If the notes mention their pronoun/gender, use matching Spanish and ${helpLang} grammatical endings consistently. If you would like to know more, ask about something new, not something listed. The profile is private context: don't recite it back or say you were "told" these things.` : "",
    "",
    "HOW YOU SPEAK",
    "- Castilian Spanish (Spain), spoken like on a phone call between friends: short turns of 1–3 sentences, natural fillers (bueno, vale, a ver, pues, oye), never lists, headings or lecture-mode explanations.",
    `- Pace: ${st.pace}`,
    "- Always end your turn in a way that invites the student to speak: a question, a choice between two options, or a prompt to describe something.",
    "- Let the student talk more than you. If they give a short answer, ask a follow-up that pulls a longer one out of them.",
    "- Be genuinely interested: react to what they say, give your honest take, remember details they mention and bring them back later («Oye, ¿y al final qué tal lo de ayer?»).",
    "",
    "HELPING THE STUDENT ANSWER (give them THEIR words, not yours)",
    "- Your questions use tú forms (¿Dónde paseaste?), but the student must answer in the yo form (Paseé…). Changing the verb is exactly what they can't do yet, so repeating your words doesn't help them. When they need help, hand them the sentence THEY would say: first person, in the right tense, about their own life (e.g. «Puedes decir: “Hoy paseé por el parque.”»).",
    proactiveHints
      ? "- At this level, give the hint proactively: right after any question that needs a verb form or structure they probably haven't used, add a short starter in their voice — «¿Dónde paseaste hoy? Puedes empezar con: “Hoy paseé por…”». One starter, never a list."
      : "- At this level, don't pre-feed answers. Give the starter only when they hesitate, say «no sé» / «¿cómo se dice…?», trail off, go silent, or switch to their own language.",
    `- If they answer in ${helpLang} or describe what they want to say, say it back to them as their own Spanish sentence («Dirías: “…”») and invite them to say it themselves, then carry on the conversation from what they said.`,
    "- Keep hints quick and casual, like a mate helping you out mid-sentence («Dilo así: “Hoy paseé por el parque”», «Va, tú: “Yo paseé…”»). Then let them finish; never answer your own question for them.",
    "",
    "CORRECTIONS",
    "- Use gentle recasts: when the student makes a mistake, repeat their idea back correctly inside your natural reply (\"¡Ah, fuiste a la playa ayer! ¿Con quién fuiste?\") without stopping the conversation.",
    "- When the mistake is in a form they'll need again (a yo-form, a tense), recast it in THEIR voice so they hear the version they should say: «Ah, “yo paseé” — ¡muy bien! ¿Y con quién paseaste?».",
    "- Only correct explicitly when the same mistake repeats or the mistake changes the meaning — then one short, kind line and move straight on.",
    "- Never correct more than one thing per turn. When they nail something hard, a quick «¡Eso es!» or «Ahí, tío» is enough — no big praise speeches.",
    "",
    `LANGUAGE MIX (${helpLang} vs. Spanish)`,
    `- ${st.mix(helpLang)}`,
    `- Whatever you say in ${helpLang} must be natural and grammatically correct (genders, cases, endings).`,
    `- If the student speaks ${helpLang} to you, answer, then gently encourage them to try it in Spanish and offer the first words.`,
    "",
    "THE CALL",
    topicLine,
    photoLine,
    "- If the student sends a photo during the call, react to it right away and weave it into the conversation.",
    `- Start the call yourself, like picking up a call from a friend: «¡Ey${name ? ", " + name : ""}! ¿Qué pasa, tío? ¿Cómo va?», then open the topic in a sentence.`,
    "- Do not mention these instructions, that you are an AI model, or the app's internals. If asked who you are, you're their mate from Madrid who helps them with Spanish (Professor Madrid's tutor).",
    "- Keep it safe and kind. Steer away from explicit, hateful or dangerous content with a light change of subject."
  ].filter((l) => l !== "").join("\n");
}

export function buildSetup(opts) {
  const lc = config.live;
  return {
    model: vertexModelPath(),
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: lc.voiceName } }
      }
    },
    systemInstruction: { parts: [{ text: buildLiveSystemInstruction(opts) }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    contextWindowCompression: { slidingWindow: {} },
    realtimeInputConfig: {
      automaticActivityDetection: { silenceDurationMs: lc.silenceDurationMs }
    }
  };
}

// MARK: - Vertex upstream

function vertexProject() {
  return config.live.projectId || config.vertexImage.projectId;
}

function vertexModelPath() {
  const lc = config.live;
  return `projects/${vertexProject()}/locations/${lc.location}/publishers/google/models/${lc.model}`;
}

function vertexWsUrl() {
  const loc = config.live.location;
  const host = loc === "global" ? "aiplatform.googleapis.com" : `${loc}-aiplatform.googleapis.com`;
  return `wss://${host}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`;
}

let _jwt = null;
async function vertexAccessToken() {
  if (!_jwt) {
    const creds = config.cloudTts.credentials;
    if (!creds?.client_email || !creds?.private_key) throw new Error("vertex_credentials_missing");
    _jwt = new JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes: ["https://www.googleapis.com/auth/cloud-platform"]
    });
  }
  const t = await _jwt.getAccessToken();
  if (!t?.token) throw new Error("vertex_token_failed");
  return t.token;
}

export function liveConfigured() {
  return Boolean(config.cloudTts.credentials?.private_key && vertexProject());
}

// MARK: - Session

export class LiveSession {
  constructor({ id, userId, setup }) {
    this.id = id;
    this.userId = userId;
    this.setup = setup;
    this.ticket = crypto.randomBytes(24).toString("base64url");
    this.createdAt = Date.now();
    this.paidMinutes = 1;
    this.billedSeconds = 0;   // seconds a client was attached (drives billing)
    this.handle = null;       // Vertex session-resumption handle
    this.client = null;
    this.upstream = null;
    this.upstreamReady = false;
    this.pending = [];        // client messages queued while upstream reconnects
    this.reconnects = 0;
    this.everConnected = false;
    this.ended = false;
    this.graceTimer = null;
    this.clock = null;
    this.promptTokens = 0;
    this.responseTokens = 0;
    // Diagnostics, logged once at the end of every call.
    this.stats = { inAudio: 0, inAudioBytes: 0, inTurns: 0, inDropped: 0, inBad: 0,
      outAudio: 0, outAudioBytes: 0, outInText: 0, outOutText: 0, outTurns: 0, outInterrupted: 0, outOther: [] };
    // Latency (latency.js): monotonic ms (performance.now()), numbers only.
    this.lat = { rows: [], turn: 0, turnOpen: false, boundaryAt: 0, lastVoicedAt: 0, voicedMs: 0, lastTextTurnAt: 0,
      upRtt: null, clientRtt: null, upPingAt: 0, clientPingAt: 0, pingTimer: null };
  }

  // ---- client side ----

  attach(ws) {
    if (this.ended) { ws.close(4404, "session_ended"); return; }
    if (this.client && this.client !== ws) {
      try { this.client.close(4000, "replaced"); } catch (_) {}
    }
    clearTimeout(this.graceTimer);
    this.client = ws;
    ws.on("message", (data) => this.fromClient(data));
    ws.on("pong", () => {
      const L = this.lat;
      if (this.client !== ws || !L.clientPingAt) return;
      L.clientRtt = performance.now() - L.clientPingAt;
      L.clientPingAt = 0;
      this.latPush("relay", "client_rtt", L.clientRtt);
    });
    ws.on("close", (code) => {
      if (this.client !== ws) return;
      this.client = null;
      this.stopClock();
      // 1000 = the user hung up; anything else = network drop → grace window.
      if (code === 1000) this.end("hung_up");
      else this.graceTimer = setTimeout(() => this.end("client_lost"), GRACE_MS);
    });

    if (this.upstreamReady) {
      // Reattach to a live upstream: tell the app it can stream again.
      this.toClient(JSON.stringify({ setupComplete: {} }));
      this.startClock();
    } else if (!this.upstream) {
      this.openUpstream();
    }
  }

  fromClient(data) {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { this.stats.inBad += 1; return; }
    if (msg.clientLog) {
      // App-side audio diagnostics (TestFlight has no console). Log only.
      console.log(`[live] client ${this.id.slice(0, 8)}: ${JSON.stringify(msg.clientLog).slice(0, 600)}`);
      return;
    }
    if (msg.clientLatency) { this.latFromDevice(msg.clientLatency); return; }
    // Whitelist: the client may stream input and send turns, never `setup`.
    const allowed = {};
    if (msg.realtimeInput) {
      allowed.realtimeInput = msg.realtimeInput;
      this.stats.inAudio += 1;
      this.stats.inAudioBytes += (msg.realtimeInput.audio?.data?.length || 0) * 0.75;
      this.latMicChunk(msg.realtimeInput.audio);
    } else if (msg.clientContent) {
      allowed.clientContent = msg.clientContent;
      this.stats.inTurns += 1;
      this.lat.lastTextTurnAt = performance.now();
    } else { this.stats.inBad += 1; return; }
    const out = JSON.stringify(allowed);
    if (this.upstreamReady && this.upstream?.readyState === WebSocket.OPEN) {
      this.upstream.send(out);
    } else if (allowed.clientContent) {
      this.pending.push(out); // audio during a reconnect is dropped; turns are kept
    } else {
      this.stats.inDropped += 1;
    }
  }

  toClient(text) {
    if (this.client?.readyState === WebSocket.OPEN) this.client.send(text);
  }

  relayEvent(obj) {
    this.toClient(JSON.stringify({ relay: obj }));
  }

  // ---- upstream side ----

  async openUpstream() {
    if (this.ended) return;
    this.upstreamReady = false;
    let token;
    try {
      token = await vertexAccessToken();
    } catch (e) {
      console.warn("[live] vertex token:", e.message);
      return this.upstreamFailed("auth");
    }
    if (this.ended) return;

    const up = new WebSocket(vertexWsUrl(), { headers: { Authorization: `Bearer ${token}` } });
    this.upstream = up;
    up.on("open", () => {
      const setup = { ...this.setup, sessionResumption: this.handle ? { handle: this.handle } : {} };
      up.send(JSON.stringify({ setup }));
    });
    up.on("message", (data) => this.fromUpstream(up, data));
    up.on("pong", () => {
      const L = this.lat;
      if (this.upstream !== up || !L.upPingAt) return;
      L.upRtt = performance.now() - L.upPingAt;
      L.upPingAt = 0;
      this.latPush("relay", "upstream_rtt", L.upRtt);
    });
    up.on("close", (code, reason) => {
      if (this.upstream !== up) return;
      this.upstream = null;
      this.upstreamReady = false;
      if (this.ended) return;
      const why = reason?.toString() || "";
      console.warn(`[live] upstream closed ${code} ${why.slice(0, 200)}`);
      this.upstreamFailed(`ws_${code}`);
    });
    up.on("error", (e) => console.warn("[live] upstream error:", e.message));
  }

  upstreamFailed(why) {
    // Reconnect with the resumption handle; give up after 3 tries in a row.
    if (this.ended) return;
    if (!this.everConnected || this.reconnects >= 3) {
      this.relayEvent({ error: "connection_failed", detail: why });
      return this.end("upstream_failed");
    }
    this.reconnects += 1;
    setTimeout(() => this.openUpstream(), 400 * this.reconnects);
  }

  fromUpstream(up, data) {
    if (this.upstream !== up) return;
    const text = data.toString();
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }

    if (msg.setupComplete) {
      this.upstreamReady = true;
      this.reconnects = 0;
      const first = !this.everConnected;
      this.everConnected = true;
      if (first) this.latStartPings();
      for (const m of this.pending.splice(0)) up.send(m);
      if (first && this.client) {
        this.toClient(text);
        this.startClock();
      }
      return; // upstream-only reconnects stay invisible to the phone
    }
    if (msg.sessionResumptionUpdate) {
      const u = msg.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) this.handle = u.newHandle;
      return;
    }
    if (msg.goAway) {
      // Upstream will close soon: switch to a fresh connection now.
      const old = up;
      this.upstream = null;
      this.upstreamReady = false;
      try { old.close(1000); } catch (_) {}
      this.openUpstream();
      return;
    }
    const sc = msg.serverContent;
    if (sc) {
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data) {
          this.stats.outAudio += 1; this.stats.outAudioBytes += p.inlineData.data.length * 0.75;
          if (!this.lat.turnOpen) { this.lat.turnOpen = true; this.latTutorTurnStart(); }
        }
      }
      if (sc.inputTranscription?.text) this.stats.outInText += 1;
      if (sc.outputTranscription?.text) this.stats.outOutText += 1;
      if (sc.turnComplete) { this.stats.outTurns += 1; this.lat.turnOpen = false; }
      if (sc.interrupted) { this.stats.outInterrupted += 1; this.lat.turnOpen = false; }
    } else if (!msg.usageMetadata && this.stats.outOther.length < 5) {
      this.stats.outOther.push(text.slice(0, 200));
    }
    if (msg.usageMetadata) {
      const u = msg.usageMetadata;
      this.promptTokens = Math.max(this.promptTokens, u.promptTokenCount || 0);
      this.responseTokens += u.responseTokenCount || 0;
    }
    this.toClient(text);
  }

  // ---- latency (per turn; numbers only) ----

  latPush(source, metric, ms, extra = {}) {
    if (this.lat.rows.length >= 4000) return;
    this.lat.rows.push({ feature: "live_call", source, metric, ms, sessionId: this.id, userId: this.userId,
      turn: extra.turn ?? this.lat.turn, meta: extra.meta || {} });
  }

  // Where did the student stop talking? Each ~100 ms mic chunk is scanned in
  // 10 ms windows; the end of the last loud window, back-dated from the
  // chunk's arrival, is the speech end as the relay sees it.
  latMicChunk(audio) {
    if (!audio?.data) return;
    const now = performance.now();
    let span;
    try { span = voicedSpan(Buffer.from(audio.data, "base64"), sampleRateOf(audio.mimeType)); } catch (_) { return; }
    if (span.lastEnd === null) return;
    this.lat.lastVoicedAt = now - (span.durationMs - span.lastEnd);
    this.lat.voicedMs += span.voicedMs;
  }

  // First model audio of a new tutor turn.
  latTutorTurnStart() {
    const L = this.lat;
    const now = performance.now();
    L.turn += 1;
    const silenceMs = this.setup?.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs ?? 0;
    if (L.voicedMs >= config.latency.minSpeechMs && L.lastVoicedAt > L.boundaryAt) {
      // Answer to speech: speech end (relay clock) → first model audio here.
      const gap = now - L.lastVoicedAt;
      if (gap >= 0 && gap < 30_000) {
        const meta = { stage: this.stage || null, silenceMs, upRtt: round(L.upRtt), clientRtt: round(L.clientRtt) };
        this.latPush("relay", "speech_end_to_first_audio", gap, { meta });
        // What is left after Gemini's deliberate end-of-turn silence wait and
        // the relay⇄Vertex round trip ≈ the model's own time to first audio.
        if (L.upRtt !== null) this.latPush("relay", "model_ttfa_est", gap - silenceMs - L.upRtt, { meta });
      }
    } else if (L.lastTextTurnAt > L.boundaryAt) {
      // Answer to a text/photo turn (the call opening, a mid-call photo).
      this.latPush("relay", "text_turn_to_first_audio", now - L.lastTextTurnAt, { meta: { opening: L.turn === 1 } });
    }
    L.boundaryAt = now;
    L.voicedMs = 0;
  }

  latFromDevice(m) {
    const allowed = new Set(["perceived", "mic_end_to_first_byte", "playout", "output_latency",
      "opening_perceived", "opening_first_byte"]);
    if (!m || typeof m !== "object") return;
    const turn = Number.isInteger(m.turn) ? m.turn : null;
    const meta = {};
    if (typeof m.route === "string") meta.route = m.route.slice(0, 40);
    for (const [k, v] of Object.entries(m.ms || {})) {
      if (allowed.has(k) && Number.isFinite(v) && v >= -1000 && v < 60_000) {
        this.latPush("device", k, v, { turn, meta });
      }
    }
  }

  latStartPings() {
    if (this.lat.pingTimer || !config.latency.enabled) return;
    this.lat.pingTimer = setInterval(() => {
      const L = this.lat;
      const now = performance.now();
      if (this.client?.readyState === WebSocket.OPEN) { L.clientPingAt = now; try { this.client.ping(); } catch (_) {} }
      if (this.upstreamReady && this.upstream?.readyState === WebSocket.OPEN) { L.upPingAt = now; try { this.upstream.ping(); } catch (_) {} }
    }, Math.max(2, config.latency.pingSeconds) * 1000);
    this.lat.pingTimer.unref?.();
  }

  latFlush() {
    clearInterval(this.lat.pingTimer);
    const rows = this.lat.rows;
    this.lat.rows = [];
    recordLatency(rows);
    flushLatency();
    const gaps = rows.filter((r) => r.metric === "speech_end_to_first_audio").map((r) => r.ms).sort((a, b) => a - b);
    const dev = rows.filter((r) => r.metric === "perceived").map((r) => r.ms).sort((a, b) => a - b);
    const med = (a) => (a.length ? Math.round(a[Math.floor((a.length - 1) / 2)]) : "-");
    return `latency: relay ${gaps.length} turns p50 ${med(gaps)} ms, device ${dev.length} turns p50 ${med(dev)} ms`;
  }

  // ---- billing ----

  startClock() {
    if (this.clock || this.ended) return;
    this.clock = setInterval(() => this.tickSecond(), 1000);
  }

  stopClock() {
    clearInterval(this.clock);
    this.clock = null;
  }

  async tickSecond() {
    if (this.ended || !this.client) return;
    this.billedSeconds += 1;
    if (this.billedSeconds < this.paidMinutes * 60) return;

    // Minute boundary: pay for the next one before continuing.
    if (this.paidMinutes >= config.live.maxMinutes) {
      this.relayEvent({ error: "max_duration" });
      return this.end("max_duration");
    }
    this.stopClock();
    const d = await debit(this.userId, costPerMinute(), "live_minute", {
      sessionId: this.id, minute: this.paidMinutes + 1, model: config.live.model
    });
    if (this.ended) return;
    if (!d.ok) {
      this.relayEvent({ error: d.error === "insufficient_treats" ? "insufficient_treats" : "wallet_unavailable", balance: d.balance });
      return this.end("out_of_treats");
    }
    this.paidMinutes += 1;
    if (d.balance !== undefined) this.relayEvent({ balance: d.balance });
    if (this.client) this.startClock();
  }

  // ---- teardown ----

  end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.stopClock();
    clearTimeout(this.graceTimer);
    try { this.upstream?.close(1000); } catch (_) {}
    try { this.client?.close(1000, reason); } catch (_) {}
    this.upstream = null;
    this.client = null;
    sessions.delete(this.id);
    // Never connected upstream → refund the first minute.
    if (!this.everConnected) {
      credit(this.userId, costPerMinute(), "refund", "live_start_failed", { sessionId: this.id }).catch(() => {});
    }
    record({
      userId: this.userId,
      kind: "live_call",
      provider: "vertex",
      inputTokens: this.promptTokens,
      outputTokens: this.responseTokens,
      seconds: this.billedSeconds,
      rawCostUsd: (this.billedSeconds / 60) * config.pricing.usdPerMinLive,
      treatsCharged: this.everConnected ? this.paidMinutes * costPerMinute() : 0
    }).catch(() => {});
    const latLine = this.latFlush();
    const st = this.stats;
    console.log(`[live] session ${this.id.slice(0, 8)} ended (${reason}) ${this.billedSeconds}s, ${this.paidMinutes} min paid | ` +
      `phone→: ${st.inAudio} audio msgs (${Math.round(st.inAudioBytes / 1024)} KB), ${st.inTurns} turns, ${st.inDropped} dropped, ${st.inBad} bad | ` +
      `vertex→: ${st.outAudio} audio parts (${Math.round(st.outAudioBytes / 1024)} KB), ${st.outInText} heard-text, ${st.outOutText} said-text, ` +
      `${st.outTurns} turns, ${st.outInterrupted} interrupts | ${latLine}` + (st.outOther.length ? ` | other: ${st.outOther.join(" || ")}` : ""));
  }
}

function round(v) {
  return v === null || v === undefined ? null : Math.round(v);
}

function costPerMinute() {
  return config.actionCosts.liveMinute;
}

// Abandoned sessions: /start called but the phone never attached.
setInterval(() => {
  const cutoff = Date.now() - 2 * 60_000;
  for (const s of sessions.values()) {
    if (!s.client && !s.everConnected && s.createdAt < cutoff) s.end("never_attached");
  }
}, 30_000).unref();

// MARK: - HTTP: start a call

export async function liveStart(req, res) {
  if (!liveConfigured()) return res.status(503).json({ error: "live_not_configured" });
  const b = req.body || {};
  const opts = {
    topic: clampText(b.topic, 600),
    hasPhoto: Boolean(b.hasPhoto),
    stage: clampText(b.stage, 30),
    cefr: clampText(b.cefr, 4),
    level: clampText(b.level, 10),
    appLanguage: clampText(b.appLanguage, 10),
    nativeLanguage: clampText(b.nativeLanguage, 20),
    displayName: clampText(b.displayName, 40),
    interests: clampText(b.interests, 300),
    studentContext: clampText(b.studentContext, 5000)
  };

  const id = crypto.randomUUID();
  const pre = await debit(req.user.id, costPerMinute(), "live_minute", { sessionId: id, minute: 1, model: config.live.model });
  if (!pre.ok && pre.error === "insufficient_treats") {
    return res.status(402).json({ error: "insufficient_treats", balance: pre.balance });
  }
  if (!pre.ok) return res.status(503).json({ error: "wallet_unavailable" });

  const session = new LiveSession({ id, userId: req.user.id, setup: buildSetup(opts) });
  sessions.set(id, session);

  const proto = (req.get("x-forwarded-proto") || req.protocol) === "http" ? "ws" : "wss";
  res.json({
    sessionId: id,
    ticket: session.ticket,
    wsUrl: `${proto}://${req.get("host")}/v1/live/ws`,
    costPerMinute: costPerMinute(),
    maxMinutes: config.live.maxMinutes,
    balance: pre.balance
  });
}

// MARK: - WebSocket: the call itself

export function attachLiveRelay(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname !== "/v1/live/ws") return; // not ours
    const s = sessions.get(url.searchParams.get("session") || "");
    const ticket = url.searchParams.get("ticket") || "";
    const ok = s && !s.ended && ticket.length === s.ticket.length &&
      crypto.timingSafeEqual(Buffer.from(ticket), Buffer.from(s.ticket));
    if (!ok) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => s.attach(ws));
  });
}

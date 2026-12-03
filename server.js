#!/usr/bin/env node
// Voxtakes MCP server (stdio, zero dependencies, node >= 18).
// Wraps the Voxtakes developer API with an x-api-key header so agents can:
//   dub_video -> (script gate) -> get_script -> approve_script -> wait_job
//   -> download_master, plus redub_line (1 line = 1 minute billing),
//   speech (tts_*), voice library (*_voice / list_voices / audition_voice),
//   music (music_* / *_lyrics), sound effects (sfx_*) and the episode lane
//   (shows / episodes / dub_episode / cast editing).
//
// Config (env): VOXTAKES_API_KEY (required), VOXTAKES_BASE (default https://app.voxtakes.com)
//
// Protocol: JSON-RPC 2.0 over stdio, newline-delimited. Implements initialize,
// tools/list, tools/call — the minimum honest MCP surface, no SDK needed.

const KEY = process.env.VOXTAKES_API_KEY || "";
const BASE = (process.env.VOXTAKES_BASE || "https://app.voxtakes.com").replace(/\/+$/, "");
const PROTOCOL = "2024-11-05";
const VERSION = "0.2.0";

if (!KEY) {
  process.stderr.write("voxtakes-mcp: VOXTAKES_API_KEY is not set (create one at app.voxtakes.com/keys)\n");
  process.exit(1);
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "x-api-key": KEY, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML error pages */ }
  if (!res.ok) {
    const msg = (json && (json.error || (json.data && json.data.error))) || `HTTP ${res.status}`;
    const err = new Error(msg); err.status = res.status; err.code = json && json.code; throw err;
  }
  return json ? (json.data !== undefined ? json.data : json) : {};
}

// upload a local file straight to the returned presigned PUT url
async function uploadFile(name, bytesB64, type) {
  const size = Math.floor(bytesB64.length * 3 / 4);
  const ct = type || "video/mp4";
  const { key, putUrl } = await api("POST", "/api/uploads", { name, type: ct, size });
  const buf = Buffer.from(bytesB64, "base64");
  const r = await fetch(putUrl, { method: "PUT", body: buf, headers: { "content-type": ct } });
  if (!r.ok) throw new Error("upload PUT failed (" + r.status + ")");
  return key;
}

const LANGS = ["en", "es", "de", "ja", "fr", "ko", "pt", "zh"];

const TOOLS = [
  {
    name: "dub_video",
    description: "Translate + dub a video. src = {kind:'url',url} (YouTube etc.) or {kind:'upload',key} (from presign_upload). langs: subset of en,es,de,ja,fr,ko,pt,zh. delivery: voice|subs|clean(hard-sub erase). gate:true (default) parks the job at status='script' with preview clips + full script; the preview pass bills 25% of the dub price (eco half; episode analysis-only 10%) when the script lands and is non-refundable — approve_script releases the full render (preview lines reused, not re-billed). speed:'eco' (default 'std') = Economy delivery: identical pipeline on our off-peak GPU pool, HALF credits, 48h target window — paid plans only. Returns job id/status.",
    inputSchema: { type: "object", properties: {
      src: { type: "object" }, langs: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
      delivery: { type: "object", properties: { voice: { type: "boolean" }, subs: { type: "boolean" }, clean: { type: "boolean" } } },
      speed: { type: "string", enum: ["std", "eco"], description: "eco = half credits, 48h target (paid plans only)" },
      style: { type: "string", enum: ["clean", "karaoke", "karaoke_tw", "bilingual"] },
      gate: { type: "boolean" } }, required: ["src", "langs"] },
  },
  {
    name: "presign_upload",
    description: "Get an upload slot: returns {key, putUrl}. PUT the bytes to putUrl (Content-Type = type), then pass key to dub_video as src={kind:'upload',key} or to create_voice as srcKey. type defaults to video/mp4; use audio/mpeg|audio/wav for voice-clone samples. Trial plan caps at 20 MB.",
    inputSchema: { type: "object", properties: {
      name: { type: "string" }, size: { type: "number" }, type: { type: "string" } }, required: ["name", "size"] },
  },
  {
    name: "upload_video",
    description: "One-shot convenience: base64 bytes -> presigned PUT -> returns the key for dub_video / create_voice. Prefer presign_upload for large files.",
    inputSchema: { type: "object", properties: {
      name: { type: "string" }, data_b64: { type: "string" }, type: { type: "string" } }, required: ["name", "data_b64"] },
  },
  {
    name: "get_job",
    description: "Poll a dubbing job: status queued|script|running|done|error|cancelled, minutes billed, per-language results with keys. Also advances server-side state.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "wait_job",
    description: "Poll until terminal (done/error/cancelled) or a parked 'script' gate state, with backoff. Default timeout 10 min.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, timeout_s: { type: "number" } }, required: ["id"] },
  },
  {
    name: "get_script",
    description: "When a gated job reaches status 'script': full per-line translation (src+tgt, QC scores, glossary misses) + the preview sample URLs. Review checkpoint — the preview pass is already billed; cancelling here refunds the render hold.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "approve_script",
    description: "Release a gated render; optionally fix lines first: edits={lang:{lineIndex:'new text'}}. Billing starts here: 1 credit-minute per finished minute per language (preview lines already synthesised are reused, not re-billed; the gate preview pass was billed separately).",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, edits: { type: "object" } }, required: ["id"] },
  },
  {
    name: "redub_line",
    description: "Re-record ONE line of a finished job (text change, speed 0.75-1.5, or retake:true re-roll). Bills 1 credit-minute per edited line — never a full re-render.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, lang: { type: "string" }, line: { type: "number" },
      text: { type: "string" }, speed: { type: "number" }, retake: { type: "boolean" } },
      required: ["id", "line"] },
  },
  {
    name: "download_master",
    description: "Short-lived (600s) URL of the dubbed master mp4 for one language.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, lang: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_lines",
    description: "Per-line transcript of a finished language version: start/end/src/tgt/qc(0-1)/qc_text/gloss_miss.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, lang: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_credits",
    description: "Plan + remaining credits in milli-minutes (1000 = 1 credit-minute = 1 finished video minute).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cancel_job",
    description: "Cancel a queued dubbing job (a running GPU job finishes and bills). At the 'script' gate the render hold refunds in full; the preview pass (25% of dub price) is non-refundable once previews exist.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  // ---- speech lane (2026-12-03: one async rate for every engine) ----------
  {
    name: "tts_submit",
    description: "Synthesize speech. {text ≤5000, engine: idx|breeze|ming|fish|mimo|dots, mode: builtin|clone|design, voiceId? (library ref), voice? (dots preset ref_m|ref_f|ref_emo_soft|ref_emo_warm|ref_spd_slow|ref_spd_fast), description? (design, 1-500 chars), style?, lang? (auto or engine-listed codes), format: mp3|wav, eco?}. Engine×mode: idx=clone; breeze/ming=clone+design; fish=clone; mimo=builtin+clone+design (vendor API, finishes seconds after claim); dots=builtin presets only (zh). All engines price at the single async rate (the former mimo ×1.5 surcharge was removed 2026-12-03). Held at submit by estimated seconds, settled by real audio seconds. Returns job id/status.",
    inputSchema: { type: "object", properties: {
      text: { type: "string" }, engine: { type: "string" }, mode: { type: "string" },
      voiceId: { type: "string" }, voice: { type: "string" }, description: { type: "string" },
      style: { type: "string" }, lang: { type: "string" }, format: { type: "string", enum: ["mp3", "wav"] },
      eco: { type: "boolean" } }, required: ["text"] },
  },
  {
    name: "get_tts",
    description: "Poll one speech job; reading finalizes it (settles by real audio seconds). When done the row carries audioUrl (presigned).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "cancel_tts",
    description: "Cancel a queued/running speech job — full escrow refund.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  // ---- voice library -----------------------------------------------------
  {
    name: "list_voices",
    description: "Your voice library + the official shelf. Reading advances pending/designing rows (poll-on-read): status, refKey, previewKey, audition fields, design takes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_voice",
    description: "Clone a voice from your own sample: {name, srcKey (an /api/uploads key of audio bytes), langHint?, audition?: idx|breeze|fish (speaks a short sample clip after normalization)}. Row lands pending→ready; auditionError (GPU busy) is non-fatal. free_trial caps at 3 voices.",
    inputSchema: { type: "object", properties: {
      name: { type: "string" }, srcKey: { type: "string" }, langHint: { type: "string" },
      audition: { type: "string", enum: ["idx", "breeze", "fish"] } }, required: ["name", "srcKey"] },
  },
  {
    name: "design_voice",
    description: "Design a voice from a text description: {name, description ≤500 chars, engine?: mimo (default) | breeze}. Returns status designing → choose with candidate takes (poll list_voices), then freeze_voice.",
    inputSchema: { type: "object", properties: {
      name: { type: "string" }, description: { type: "string" }, engine: { type: "string", enum: ["mimo", "breeze"] } },
      required: ["name", "description"] },
  },
  {
    name: "freeze_voice",
    description: "Freeze a chosen design take into the usable clone reference: {id, take}.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, take: { type: "number" } }, required: ["id", "take"] },
  },
  {
    name: "delete_voice",
    description: "Delete a library voice (frees a cap slot). {id}.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "audition_voice",
    description: "Presigned 600s GET of a voice sample: {id, part?: 'audition' (engine audition clip), take? (design candidate before freezing)}. Default signs the ready clone reference wav.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, part: { type: "string" }, take: { type: "number" } }, required: ["id"] },
  },
  // ---- music lane ---------------------------------------------------------
  {
    name: "music_submit",
    description: "Generate a song: {caption ≤1500 (style prompt), lyrics ≤3000 or '' for instrumental, seconds 15..300, instrumental?, seed?}. Rides the same async queue/seconds billing as speech; a render takes minutes (response carries etaMinutes). Returns job id/status.",
    inputSchema: { type: "object", properties: {
      caption: { type: "string" }, lyrics: { type: "string" }, seconds: { type: "number" },
      instrumental: { type: "boolean" }, seed: { type: "number" } }, required: ["caption", "seconds"] },
  },
  {
    name: "get_music",
    description: "Poll one music job; reading finalizes it (settles by real audio seconds). Done rows carry audioUrl.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "cancel_music",
    description: "Cancel a queued/running music job — full escrow refund.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "write_lyrics",
    description: "LLM lyric draft for a song: {description ≤500, lang?, title?} -> {job} (poll get_lyrics).",
    inputSchema: { type: "object", properties: {
      description: { type: "string" }, lang: { type: "string" }, title: { type: "string" } }, required: ["description"] },
  },
  {
    name: "get_lyrics",
    description: "Poll a lyric draft: {job} -> {status: pending|done|error, lyrics?}.",
    inputSchema: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
  },
  // ---- sound effects ------------------------------------------------------
  {
    name: "sfx_submit",
    description: "Stable Audio 3 Small SFX: {text ≤180 (English works best), duration 0.5..12 s, width? (stereo widening bool), seed?, format: mp3|wav}. Same async queue + seconds billing as speech. Returns job id/status.",
    inputSchema: { type: "object", properties: {
      text: { type: "string" }, duration: { type: "number" }, width: { type: "boolean" },
      seed: { type: "number" }, format: { type: "string", enum: ["mp3", "wav"] } }, required: ["text", "duration"] },
  },
  {
    name: "get_sfx",
    description: "Poll one sound-effect job; reading finalizes it and echoes the seed actually used. Done rows carry audioUrl.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "cancel_sfx",
    description: "Cancel a queued/running sound effect — full escrow refund.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "sfx_library",
    description: "The official preset effect shelf (curated prompts + preview audio keys).",
    inputSchema: { type: "object", properties: {} },
  },
  // ---- episode lane (series dubbing with cast sheet) ----------------------
  {
    name: "list_shows",
    description: "Your series: [{id,name,nEpisodes,nDubbed,createdAt}].",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_show",
    description: "Create a series container: {name} -> {id}.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "get_show",
    description: "One series + its episodes with live status (poll-on-read advances active episode jobs): {show, episodes[]}. Use this to poll an episode dub job's progress.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "create_episode",
    description: "Attach an episode to a series: {showId, title, lang?, jobId? (reuse an existing dub job)} -> episode row.",
    inputSchema: { type: "object", properties: {
      showId: { type: "string" }, title: { type: "string" }, lang: { type: "string" }, jobId: { type: "string" } },
      required: ["showId", "title"] },
  },
  {
    name: "dub_episode",
    description: "Start an episode dub: {id, langs, src?, delivery?, style?, speed?} -> {episode, job}. The job gates at 'script' like dub_video but the pass is analysis-only (10%): ASR + speaker attribution + translation, NO preview TTS. Review the cast sheet (get_episode_cast) and lines, fix roles with set_episode_cast, drop lines with drop_episode_line, then approve_script on the job id.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, langs: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
      src: { type: "object" }, delivery: { type: "object" }, style: { type: "string" }, speed: { type: "string" } },
      required: ["id", "langs"] },
  },
  {
    name: "get_episode_cast",
    description: "The episode cast sheet: per-line speaker roles + voice mapping (read while parked at the script gate).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "set_episode_cast",
    description: "Fix speaker attribution before approval: {id, edits:{lineIdx: role}} — stores cast_edits; the render carries the per-line voice map.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, edits: { type: "object" } }, required: ["id", "edits"] },
  },
  {
    name: "drop_episode_line",
    description: "Remove one parked-script line: {id, i} — renumbers lines and the cast sheet in lockstep.",
    inputSchema: { type: "object", properties: {
      id: { type: "string" }, i: { type: "number" } }, required: ["id", "i"] },
  },
];

async function callTool(name, args) {
  switch (name) {
    case "dub_video": {
      const body = { src: args.src, langs: args.langs,
        ...(args.delivery ? { delivery: args.delivery } : {}),
        ...(args.speed === "eco" ? { speed: "eco" } : {}),
        ...(args.style ? { style: args.style } : {}),
        ...(args.gate === undefined ? {} : { gate: args.gate }) };
      const job = await api("POST", "/api/jobs", body);
      return { id: job.id, status: job.status, langs: job.langs,
        note: job.status === "queued" && args.gate !== false
          ? "gated: wait_job -> get_script -> (approve_script)" : "running; wait_job to finish" };
    }
    case "presign_upload":
      return api("POST", "/api/uploads", { name: args.name, type: args.type || "video/mp4", size: args.size });
    case "upload_video":
      return { key: await uploadFile(args.name, args.data_b64, args.type) };
    case "get_job":
      return api("GET", `/api/jobs/${args.id}`);
    case "wait_job": {
      const deadline = Date.now() + (args.timeout_s || 600) * 1000;
      let delay = 2000;
      for (;;) {
        const j = await api("GET", `/api/jobs/${args.id}`);
        if (["done", "error", "cancelled", "script"].includes(j.status)) return j;
        if (Date.now() > deadline) return { ...j, note: "timeout, still " + j.status };
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(15000, Math.round(delay * 1.5));
      }
    }
    case "get_script": {
      const j = await api("GET", `/api/jobs/${args.id}`);
      const lines = await api("GET", `/api/jobs/${args.id}/lines?script=1`).catch(() => null);
      return { job: j, script: lines, previews: (j.gate && j.gate.previews) || [] };
    }
    case "approve_script":
      return api("POST", `/api/jobs/${args.id}/approve`, { approved: args.edits || {} });
    case "redub_line": {
      const e = { i: args.line };
      if (args.text) e.tgt = args.text;
      if (args.speed) e.speed = args.speed;
      if (args.retake) e.retake = true;
      if (!e.tgt && !e.speed && !e.retake) throw new Error("need text, speed or retake");
      return api("POST", `/api/jobs/${args.id}/redub`, { lines: [e], ...(args.lang ? { lang: args.lang } : {}) });
    }
    case "download_master":
      return api("GET", `/api/jobs/${args.id}/download?kind=video${args.lang ? "&lang=" + args.lang : ""}`);
    case "get_lines":
      return api("GET", `/api/jobs/${args.id}/lines${args.lang ? "?lang=" + args.lang : ""}`);
    case "get_credits":
      return api("GET", "/api/me");
    case "cancel_job":
      return api("POST", `/api/jobs/${args.id}/cancel`);
    // speech
    case "tts_submit": {
      const body = { text: args.text };
      for (const k of ["engine", "mode", "voiceId", "voice", "description", "style", "lang", "format"])
        if (args[k] !== undefined) body[k] = args[k];
      if (args.eco !== undefined) body.eco = args.eco;
      return api("POST", "/api/tts/submit", body);
    }
    case "get_tts":
      return api("GET", `/api/tts/${args.id}`);
    case "cancel_tts":
      return api("POST", `/api/tts/${args.id}/cancel`);
    // voices
    case "list_voices":
      return api("GET", "/api/voices");
    case "create_voice": {
      const body = { name: args.name, srcKey: args.srcKey };
      if (args.langHint) body.langHint = args.langHint;
      if (args.audition) body.audition = args.audition;
      return api("POST", "/api/voices", body);
    }
    case "design_voice": {
      const body = { action: "design", name: args.name, description: args.description };
      if (args.engine) body.engine = args.engine;
      return api("POST", "/api/voices", body);
    }
    case "freeze_voice":
      return api("POST", "/api/voices", { action: "freeze", id: args.id, take: args.take });
    case "delete_voice":
      return api("DELETE", "/api/voices", { id: args.id });
    case "audition_voice": {
      const q = new URLSearchParams({ id: args.id });
      if (args.part) q.set("part", args.part);
      if (args.take !== undefined) q.set("take", String(args.take));
      return api("GET", "/api/voices/audition?" + q.toString());
    }
    // music
    case "music_submit": {
      const body = { caption: args.caption, seconds: args.seconds };
      if (args.lyrics !== undefined) body.lyrics = args.lyrics;
      if (args.instrumental !== undefined) body.instrumental = args.instrumental;
      if (args.seed !== undefined) body.seed = args.seed;
      return api("POST", "/api/music/submit", body);
    }
    case "get_music":
      return api("GET", `/api/music/${args.id}`);
    case "cancel_music":
      return api("POST", `/api/music/${args.id}/cancel`);
    case "write_lyrics": {
      const body = { description: args.description };
      if (args.lang) body.lang = args.lang;
      if (args.title) body.title = args.title;
      return api("POST", "/api/music/lyrics", body);
    }
    case "get_lyrics":
      return api("GET", "/api/music/lyrics?job=" + encodeURIComponent(args.job));
    // sfx
    case "sfx_submit": {
      const body = { text: args.text, duration: args.duration };
      for (const k of ["width", "seed", "format"]) if (args[k] !== undefined) body[k] = args[k];
      return api("POST", "/api/sfx/submit", body);
    }
    case "get_sfx":
      return api("GET", `/api/sfx/${args.id}`);
    case "cancel_sfx":
      return api("POST", `/api/sfx/${args.id}/cancel`);
    case "sfx_library":
      return api("GET", "/api/sfx/library");
    // episodes
    case "list_shows":
      return api("GET", "/api/episodes/shows");
    case "create_show":
      return api("POST", "/api/episodes/shows", { name: args.name });
    case "get_show":
      return api("GET", `/api/episodes/shows/${args.id}`);
    case "create_episode": {
      const body = { title: args.title };
      if (args.lang) body.lang = args.lang;
      if (args.jobId) body.jobId = args.jobId;
      return api("POST", `/api/episodes/shows/${args.showId}/episodes`, body);
    }
    case "dub_episode": {
      const body = { langs: args.langs };
      for (const k of ["src", "delivery", "style", "speed"]) if (args[k] !== undefined) body[k] = args[k];
      return api("POST", `/api/episodes/episodes/${args.id}/dub`, body);
    }
    case "get_episode_cast":
      return api("GET", `/api/episodes/episodes/${args.id}/cast`);
    case "set_episode_cast":
      return api("PATCH", `/api/episodes/episodes/${args.id}/cast`, { edits: args.edits });
    case "drop_episode_line":
      return api("POST", `/api/episodes/episodes/${args.id}/lines`, { i: args.i });
    default: throw new Error("unknown tool: " + name);
  }
}

// ---- JSON-RPC over stdio ---------------------------------------------------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function replyErr(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    handle(m).catch(e => replyErr(m.id ?? null, -32603, String(e && e.message || e)));
  }
});

async function handle(m) {
  const { id, method, params } = m;
  if (method === "initialize") {
    reply(id, { protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: "voxtakes-mcp", version: VERSION } });
  } else if (method === "notifications/initialized") {
    // no response for notifications
  } else if (method === "tools/list") {
    reply(id, { tools: TOOLS });
  } else if (method === "tools/call") {
    const { name, arguments: args } = params || {};
    try {
      const out = await callTool(name, args || {});
      reply(id, { content: [{ type: "text", text: JSON.stringify(out, null, 1) }] });
    } catch (e) {
      reply(id, { content: [{ type: "text", text: JSON.stringify({ error: String(e.message || e), code: e.code || null, http: e.status || null }) }],
        isError: true });
    }
  } else if (method === "ping") {
    reply(id, {});
  } else if (id !== undefined) {
    replyErr(id, -32601, "method not found: " + method);
  }
}

process.stderr.write(`voxtakes-mcp ready (base=${BASE}, key=${KEY.slice(0, 11)}…)\n`);

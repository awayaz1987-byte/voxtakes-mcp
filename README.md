# voxtakes-mcp

MCP server for [Voxtakes](https://voxtakes.com) — AI video dubbing, translation,
subtitles and hard-subtitle removal in 8 languages (en es de ja fr ko pt zh),
plus speech synthesis, a voice clone/design library, music, sound effects and
series (episode) dubbing with a cast sheet. Line-level control everywhere.

## Setup

1. Create an API key at **app.voxtakes.com → API keys** (`vt_live_…`, shown once).
2. Add to your MCP client config (Claude Desktop / Cline / any stdio MCP host):

```json
{
  "mcpServers": {
    "voxtakes": {
      "command": "node",
      "args": ["/path/to/voxtakes-mcp/server.js"],
      "env": { "VOXTAKES_API_KEY": "vt_live_…" }
    }
  }
}
```

Or straight from GitHub (no npm publish needed): `npx -y github:awayaz1987-byte/voxtakes-mcp`.

Requirements: Node ≥ 18. Zero dependencies.

## Tools (38)

Dubbing lane:

| tool | what it does |
|---|---|
| `presign_upload` / `upload_video` | get bytes into Voxtakes (PUT slot, or one-shot base64; `type` for audio samples) |
| `dub_video` | translate + dub + subtitle a job (`gate:true` = script + preview pass first) |
| `get_job` / `wait_job` | poll / block until terminal or the script gate |
| `get_script` | at the gate: full translation, QC scores, preview samples |
| `approve_script` | release the render, optionally fixing lines (`edits`) |
| `redub_line` | re-record one line on a finished job — **1 line = 1 minute**, never a full re-render |
| `download_master` / `get_lines` | final mp4 URL (600 s) / per-line transcript with QC |
| `get_credits` / `cancel_job` | balance / cancel (gate cancel refunds the render hold) |

Speech lane (one async rate for every engine since 2026-12-03):

| tool | what it does |
|---|---|
| `tts_submit` | speech: idx / breeze / ming / fish / mimo / dots, builtin·clone·design modes |
| `get_tts` / `cancel_tts` | poll (settles by real audio seconds) / cancel with full refund |

Voice library:

| tool | what it does |
|---|---|
| `list_voices` | your library + official shelf (poll-on-read advances pending rows) |
| `create_voice` | clone from your own audio sample (`srcKey`, optional audition clip) |
| `design_voice` / `freeze_voice` | description → candidate takes → freeze the chosen take |
| `delete_voice` / `audition_voice` | free a cap slot / presigned sample URL (ref, audition clip, take) |

Music & sound effects:

| tool | what it does |
|---|---|
| `music_submit` / `get_music` / `cancel_music` | song render (caption + lyrics, 15–300 s) / poll / cancel |
| `write_lyrics` / `get_lyrics` | LLM lyric draft job / poll it |
| `sfx_submit` / `get_sfx` / `cancel_sfx` | Stable Audio 3 SFX (≤12 s) / poll / cancel |
| `sfx_library` | curated preset effect shelf |

Episode lane (series dubbing):

| tool | what it does |
|---|---|
| `list_shows` / `create_show` / `get_show` | series containers; `get_show` polls episode jobs |
| `create_episode` / `dub_episode` | attach an episode / start its dub (analysis-only gate pass, 10%) |
| `get_episode_cast` / `set_episode_cast` | read / fix per-line speaker roles before approval |
| `drop_episode_line` | remove one parked-script line (renumbers in lockstep) |

## The happy path an agent should follow

```
presign_upload → PUT bytes → dub_video(gate:true) → wait_job
→ get_script (review translation + hear the cloned-voice preview)
→ approve_script (full render billing starts here) → wait_job → download_master
```

Billing: 1 credit-minute per finished minute per language; subtitles-only
delivery costs 0.4×; hard-subtitle erase adds +0.5×. The script gate bills a
**preview pass = 25% of the dub price** (eco half; episode analysis-only 10%)
when the script lands — non-refundable; cancelling at the gate refunds the
render hold in full. Free-trial accounts: 1 language, ≤3 min, watermarked output.

## Notes

- Base URL override: `VOXTAKES_BASE` (default `https://app.voxtakes.com`).
- The key inherits the account: same credits, same plan limits, revocable instantly.
- MIT licensed.

# `storyhave-studio`

Headless, ultra-low-cost (`$0.003–$0.15`/reel), zero-censorship short-form video production engine (TikTok / Instagram Reels) driving organic single-CTA traffic to **StoryHave** (`@storyhave_bot`).

## Quick Start

1. **Install dependencies** (already installed if bootstrapped):
   ```bash
   npm install
   ```
2. **Configure credentials:**
   ```bash
   cp .env.example .env
   ```
   Fill in `GEMINI_API_KEY`, `ELEVENLABS_API_KEY` + `ELEVENLABS_VOICE_ID` (or `FISH_AUDIO_API_KEY`), and optionally `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.
3. **Drop your raw iPhone recording into `assets/input/`** and run:
   ```bash
   npm run reel1
   ```

## CLI Options

| Flag | Description |
| :--- | :--- |
| `--input, -i <path>` | Raw iPhone `.MOV` / `.mp4` path (defaults to largest video in `assets/input/`) |
| `--script <path.json>` | Use an edited or pre-written analysis JSON (`$0` Gemini cost) |
| `--audio <path.mp3\|wav>` | Use a pre-recorded voiceover file (word-aligned via `gemini-transcribe-1`) |
| `--framing <mode>` | `framed` (default: zero UI crop over blurred backdrop) or `smart-crop` |
| `--bgm <path\|none>` | Explicit BGM track or `none` (leave `assets/bgm/` empty for native TikTok sounds) |
| `--experiment-id <id>` | Custom experiment ID (defaults to `R001_TG_TUTORIAL_Vxx`) |
| `--force-analyze` | Bypass `cache/<hash>_analysis.json` and re-run Gemini |
| `--force-tts` | Bypass `cache/tts/` and re-synthesize all voice steps |
| `--no-telegram` | Skip Telegram handoff even when `.env` credentials are configured |
| `--dry-run` | Offline synthetic audio test (`$0` API cost; combine with `--script`) |

## Pipeline Stages

- **Stage 0 (`ingestVideo.ts`):** Probes raw iPhone `.MOV` (handles 120Hz VFR, full-range `yuvj420p`, HDR 10-bit), renders a cached `30fps` CFR BT.709 `yuv420p` intermediate + compact `540p` timecode-burned Gemini analysis proxy.
- **Stage 1 (`analyzeVideo.ts`):** Uploads proxy to `@google/genai` Interactions API (`fps: 2`, `content_layers: ["frames"]`), validates structured JSON with Zod, sanitizes step bounds, and enforces the TikTok-safe copy linter (auto-retrying on banned surveillance terms, URLs, or dead 0-follower CTAs).
- **Stage 2 (`synthesizeVoice.ts`):** Synthesizes per-step expressive voiceover (ElevenLabs primary with `previous_text`/`next_text` prosody continuity, or Fish Audio + `gemini-transcribe-1` alignment), trims dead air with exact timestamp shifting, and token-locks `storyhave_bot`.
- **Stage 3 (`elasticSync.ts`):** Snaps every step to an exact `30fps` integer-frame master clock (`0.000ms` drift) and applies 3-regime elastic warping (normal ramp, 3-zone `idle_middle` compression, or `1.0x` freeze-pad with `1.0x → 1.04x` push-in zoom).
- **Stage 4 (`masterRender.ts`):** Single-pass mastering to `1080x1920`, `30fps`, `yuv420p` with Montserrat ExtraBold TikTok/Reels dual safe-zone `.ass` captions, top-third opening hook banner, two-pass linear `-14 LUFS` audio mastering, optional BGM sidechain ducking, perceptual anti-duplicate entropy, and metadata stripping.
- **Stage 5 (`qaAndHandoff.ts`):** Automated QA gate (`ffprobe`, `volumedetect`, `blackdetect`, `freezedetect`, `<48MB`), `3x3` visual contact sheet (`qa_grid.png`), `copy.txt`, atomic `data/experiments.json` ledger, and optional Telegram mobile delivery.

## Development

```bash
npm run typecheck
npm test
```

## Contact

- Email: `hello@storyhave.com`
- Web: https://storyhave.com


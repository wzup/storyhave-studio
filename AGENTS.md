# `storyhave-studio` — Agent Engineering Guide (`AGENTS.md`)

This document captures the architecture, non-negotiable constraints, verified technical lessons, and operational workflows for `storyhave-studio`. Read this before modifying pipeline code, adding providers, or rendering reels.

---

## 1. Mission & Non-Negotiable Product Constraints

`storyhave-studio` is a fully headless, ultra-low-cost, zero-censorship short-form video (TikTok / Instagram Reels) production engine built to drive organic acquisition to **StoryHave** (`https://storyhave.com`) and its Telegram bot (`@storyhave_bot`) on a **brand-new 0-follower TikTok account**.

1. **Zero Manual Video Editing:** Fully headless CLI from raw input to upload-ready `1080x1920` `.mp4` + `copy.txt` + `qa_grid.png` + optional private Telegram mobile handoff. The operator uploads manually from mobile to attach native TikTok trending sounds (leave `assets/bgm/` empty when native TikTok audio will be added).
2. **Ultra-Low Unit Cost (`$0.003–$0.15` / reel):** Pay-as-you-go APIs only (no `$30+`/mo SaaS subscriptions). Rely on step-level disk caching in `cache/` so visual, caption, framing, and SFX iterations cost `$0.00`.
3. **Zero Censorship + TikTok-Safe Copy:**
   - Strictly **ban** surveillance/hacking stems across EN/ES/PT/AR (`stalk*`, `spy*`, `hack*`, `creep*`, `snoop*`, `cyberstalk*`, `surveillance`, `espiar*`, `acosar*`, `تجسس`, `اختراق`).
   - Prefer calm privacy framing (**`"privately"`**, **`"without showing up on their seen list"`**) over `"secretly"`.
   - Enforced automatically by [`src/utils/copyLinter.ts`](src/utils/copyLinter.ts) with an automatic retry loop in Stage 1 and Stage 1b.
4. **0-Follower Conversion Rules:**
   - **Single CTA per reel:** Never split memory between `storyhave.com` and `storyhave_bot` in the same video.
   - **Never say `"link in bio"`:** 0-follower Personal TikTok accounts cannot add clickable bio links (and Business accounts lose commercial trending sounds).
   - **Never burn raw `https://` or `t.me/` URLs** on screen or in captions (triggers off-platform spam filters).
5. **Pure Native FFmpeg:** Execute all media transforms via native `ffmpeg` / `ffprobe` spawned from Node.js (`child_process.spawn` with argument arrays — **never** shell string interpolation, since iOS filenames contain spaces like `ScreenRecording_12-17-2026 16-59-03_1.MOV`). No Python/MoviePy in Phase 1.
6. **Expressive UGC Voice Only:** Strictly **no `edge-tts`**. Use ElevenLabs (primary) or Fish Audio (ultra-low-cost secondary).

---

## 2. Environment, Tooling & Public Repo Security

- **Runtime:** Node.js `>= 20` (ESM `"type": "module"`, strict TypeScript via `tsx`, Vitest unit tests).
- **FFmpeg Requirements:** Requires native `ffmpeg` and `ffprobe` compiled with **`libass`, `fontconfig`, `freetype`, `harfbuzz`, `libzimg` (`zscale`), and `libx264`**.
  - On this macOS `x86_64` workstation, standalone FFmpeg 9.1 + FFprobe binaries live in `/Users/rez/.local/bin` (Homebrew is not required; avoid `ffmpeg-static` npm builds which typically omit `libass`).
  - Always bundle fonts in `assets/fonts/` (`Montserrat-ExtraBold.ttf` for EN/ES/PT, `Tajawal-ExtraBold.ttf` for AR) and pass `fontsdir='assets/fonts'` to FFmpeg's `ass=` filter for deterministic typography across machines.
- **Public GitHub Repo Hygiene (`git@github.com:wzup/storyhave-studio.git`):**
  - Git identity for this repo: `StoryHave <hello@storyhave.com>`. Push via SSH (`origin` = `git@github.com:wzup/storyhave-studio.git`).
  - **Public repo warning:** `.env`, `cache/`, `output_ready/`, `assets/input/*`, `assets/bgm/*`, `assets/sfx/*`, and `data/*.json` MUST remain `.gitignore`d. Always inspect `git diff --cached` before committing/pushing to guarantee zero secrets or personal recordings ever enter Git history.

---

## 3. Pipeline Architecture & Verified Engineering Invariants

The Phase 1 orchestrator runs **6 deterministic stages** (`Stage 0` → `Stage 5`) from [`src/cli.ts`](src/cli.ts):

### Stage 0 — Ingest & CFR Normalization ([`src/stages/ingestVideo.ts`](src/stages/ingestVideo.ts))
- **Why it exists:** iPhone ReplayKit `.MOV` recordings are extreme **VFR** (e.g., `120Hz` peak / `49.2fps` avg), tall (`1284x2778`, `9:19.5`), and full-range `yuvj420p` (`color_range=pc`) or 10-bit HDR. Warping VFR directly causes severe A/V drift and washed-out colors.
- **Invariants:**
  - Normalize once into cached `30fps` CFR BT.709 limited-range (`tv`) `yuv420p` (`cache/<hash>_cfr.mp4`). Both Stage 1 and Stage 3 consume this exact file (`0ms` drift).
  - Extract authentic source audio (`cache/<hash>_raw_audio.wav`, 48kHz stereo PCM) so Stage 4 can pull 1.0x pitch Telegram clicks, pop-ups, and story music.
  - Generate a compact `540px`-wide **timecode-burned proxy** (`%{pts:flt}s` in top-left corner, `cache/<hash>_gemini_proxy.mp4`) sent **only** to Gemini so temporal boundaries stay accurate to `±0.15s` and upload size drops from ~76 MB to ~3 MB.

### Stage 1 — Multimodal Visual Step Detection & Scripting ([`src/stages/analyzeVideo.ts`](src/stages/analyzeVideo.ts), [`src/providers/gemini.ts`](src/providers/gemini.ts))
- **Current SDK & Models Only:** Use `@google/genai >= 3.8.0` **Interactions API** (`ai.interactions.create`). Never use deprecated `gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`, or `@google/generative-ai`.
- **Resilience:** Default to `gemini-4-hydrogen` with automatic exponential backoff retries on transient `503/429` spikes and automatic fallback to `gemini-3.5-flash-lite` (`GEMINI_FALLBACK_MODEL`).
- **Video Processing Config:** Always pass `processing: { type: "static", fps: 2, content_layers: ["frames"] }` and `resolution: "medium"`, poll `ai.files.get()` until `state === "ACTIVE"`, enforce structured JSON via `response_format` + Zod (`AnalysisResultSchema`), sanitize step bounds via `sanitizeTimeline()`, run `lintAnalysisCopy()`, and delete uploaded remote files in `finally`.
- **Operator Overrides:** Cached at `cache/<hash>_analysis.json` (bypass with `--force-analyze`, or supply custom/edited JSON via `--script <path>`).
- **Stage 1b — Multilingual Localization ([`src/stages/localizeAnalysis.ts`](src/stages/localizeAnalysis.ts)):** When `--lang es|ar|pt` is passed, translates `vo_line`, `hook_banner_text`, `cover`, `tiktok_caption`, `hashtags`, and `pinned_comment` via Gemini with native TikTok Search SEO phrases while preserving exact `vid_start`, `vid_end`, `focus_box`, `privacy_blurs`, and `sound_cues`. Cached at `cache/<hash>_analysis_<lang>.json` (always verify `#` prefixes on generated hashtags).

### Stage 2 — Segmented Expressive TTS & Exact Word Timestamps ([`src/stages/synthesizeVoice.ts`](src/stages/synthesizeVoice.ts), [`src/providers/tts/`](src/providers/tts/))
- **Critical Timestamp-Trim Invariant:** **Never** run destructive FFmpeg `silenceremove` after receiving ElevenLabs timestamps — stripping leading silence shifts audio earlier and permanently lags captions. Always trim using known `trimStart`/`trimEnd` via `atrim` and subtract `trimStart` from every word via `shiftWordTimestamps()`.
- **Continuous UGC Prosody:** Pass `previous_text`, `next_text`, and a fixed `seed` across consecutive ElevenLabs calls so 7 separate clips sound like one fluid voiceover.
- **Brand Pronunciation vs Display Lock:** Map `storyhave_bot` / `@storyhave_bot` → `"Story Have bot"` via `prepareTtsText()` before TTS so engines never speak `"underscore"`, then deterministically collapse spoken tokens back into `storyhave_bot` via `applyTokenLock()` for `.ass` subtitles.
- **Automatic Free-to-Low-Cost TTS Fallback:** Uses ElevenLabs (`eleven_turbo_v2_5` for EN, `eleven_multilingual_v2` for ES/AR/PT) while free quota is available, and automatically switches to `FishAudioTTSProvider` + `GeminiTranscribeAligner` on quota/payment errors (`isTtsQuotaOrPaymentError()`).
- **Fallback Word Alignment:** Providers without native timestamps (`FishAudioTTSProvider` or `--audio <file>`) automatically invoke [`GeminiTranscribeAligner`](src/providers/alignment/geminiTranscribe.ts) (`gemini-transcribe-1` on `v1beta`, `mode: { type: "verbatim", timestamp_granularities: ["word"] }`, reading `word_info` annotations).

### Stage 3 — Frame-Snapped Elastic Sync & Privacy Blurs ([`src/stages/elasticSync.ts`](src/stages/elasticSync.ts), [`src/ffmpeg/elasticSolver.ts`](src/ffmpeg/elasticSolver.ts))
- **Master Clock Snap (`0.000ms` drift):** Quantize every step duration to exact `30fps` integer frames:
  - `targetFrames = Math.ceil((audioDurationSec + 0.15) * 30)`
  - `targetDurationSec = targetFrames / 30`
  - Pad each step's audio to exact `targetDurationSec` (`apad`) and cap each video segment to exact `targetFrames` (`trim=end_frame=...`).
- **3-Regime Crash-Proof Solver:**
  - `0.85 <= R <= 2.5`: single-zone speed ramp (`normal`).
  - `R > 2.5`: 3-zone `heavy_compress` preferring explicit `idle_middle_start`/`idle_middle_end`, dynamically adjusting edge speeds (`1.2x` up to `2.0x`) or falling back to capped uniform ramp (`<= 6.0x`) so middle time budgets never go negative.
  - `R < 0.85`: `freeze_pad` plays action at `1.0x`, clones final frame with `tpad`, and applies smooth subpixel `1.0x -> 1.04x` push-in zoom via `scale=eval=frame,crop` (never raw `zoompan`, which shimmers on crisp iOS text).
- **Privacy Blurs (`privacy_blurs`):** Apply normalized `[0..1]` `boxblur` masks in source CFR coordinates **before** elastic speed warping so masked regions (e.g., personal Telegram search contacts) stay frame-locked regardless of speed ramps.

### Stage 4 — Mastering, Dual Safe-Zone ASS & Sound Design ([`src/stages/masterRender.ts`](src/stages/masterRender.ts), [`src/ffmpeg/`](src/ffmpeg/))
- **Framing (`VIDEO_FRAMING_MODE`):**
  - Default **`framed`**: full-height iPhone recording centered over a dark blurred `1080x1920` backdrop. Never blindly center-crop `9:19.5` iPhone captures to `9:16` — it slices off ~18% vertically (deleting Telegram's top search bar and bottom Start/Message controls).
  - **`active-roi-zoom` (Phase 1.5A):** Smooth subpixel `1.0x → 1.24x` zoom-in/out centered on each step's normalized `focus_box` inside the `framed` layout. Supports optional **Result-First Cold Open (`cold_open`)** splicing ~`1.6s` of a payoff clip at `t = 0.00s` (with soft transition whoosh) — **use with caution** (see Section 4 moderation rule: never cold-open on swimwear/shirtless/face-heavy frames!).
  - Optional `--framing smart-crop` (38% upward-biased crop).
- **Custom High-CTR Cover Image ([`src/ffmpeg/coverGenerator.ts`](src/ffmpeg/coverGenerator.ts)):**
  - Renders `output_ready/<experiment_id>/cover.png` (`1080x1920`, centered inside TikTok's 3:4 Search/Profile grid safe zone) at `$0.00` cost, localized per language (`Montserrat ExtraBold` for EN/ES/PT, `Tajawal ExtraBold` for AR, auto-scaling font size on long headlines) and delivered to Telegram via `sendPhoto`.
  - Skip cover rendering and Telegram photo delivery by passing `--no-cover` or setting `"cover": null` in the analysis JSON. When generating covers, pick a clean UI/brand frame (`src_frame_time: 9.0` StoryHave bot card) rather than skin/face-heavy frames.
- **ASS Dual Safe Zones & Multilingual Shaping ([`src/ffmpeg/assGenerator.ts`](src/ffmpeg/assGenerator.ts)):**
  - Always declare `PlayResX: 1080` and `PlayResY: 1920` (omitting them makes `libass` default to `384x288` and scale margins ~5x).
  - **Critical Arabic RTL invariant:** Always set `Spacing = 0` on Arabic ASS styles (`HookBanner`, `Headline`, `Highlight`, `Caption`) and render Arabic phrases as uninterrupted runs — any non-zero `Spacing` disables HarfBuzz cursive joining and breaks Arabic letters apart.
  - Dynamic captions: `Montserrat ExtraBold` (or `Tajawal ExtraBold` for `ar`), `Fontsize=66` (`70` for `ar`), `Alignment=2`, `MarginL=90`, `MarginR=160`, `MarginV=520`, 2–3 words (`<= 18` chars) per phrase, yellow active-word pop (`{\c&H0000EAFF&\fscx106\fscy106}`).
  - Hook Banner (`0.0–2.2s`): `Alignment=8`, `MarginV=260` (clears TikTok/Reels top nav bar and sits cleanly beneath Telegram's search bar).
- **Non-Overlapping Sound Design Bed ([`src/ffmpeg/timeMap.ts`](src/ffmpeg/timeMap.ts), [`src/ffmpeg/sfxGenerator.ts`](src/ffmpeg/sfxGenerator.ts)):**
  - **Never** `atempo`-speed original Telegram clicks/pop-ups or story music (causes chipmunk distortion and overlapping chimes).
  - Map source timestamps into warped output time via `mapSourceTimeToOutputTime(srcSec, plan)`, extract crisp **1.0x native-pitch** snippets from `raw_audio.wav`, deduplicate rapid pop-ups via `deduplicateAudioEvents(min_spacing_sec: 0.55)`, synthesize clean procedural UI SFX (`typing` burst & `copy_pop` chime), and gently sidechain-duck the entire bed under the voiceover.
- **Broadcast Audio & Perceptual Entropy:**
  - Voice bus: `highpass=f=85` → `acompressor` → optional SFX/BGM `sidechaincompress` → **two-pass linear `loudnorm=I=-14:TP=-1.0:LRA=7`** (avoids single-pass dynamic pumping) → `alimiter=limit=0.95`.
  - Anti-duplicate entropy: randomized `eq` jitter (`±0.02`), `1.01x–1.025x` micro-crop rescaled back to `1080x1920`, light `noise=alls=2..3:allf=t+u`, 2-second GOP (`-g 60`), `-crf 18 -maxrate 12M -bufsize 24M`, `-map_metadata -1 -fflags +bitexact -movflags +faststart`.

### Stage 5 — QA Gate, Telemetry & Telegram Handoff ([`src/stages/qaAndHandoff.ts`](src/stages/qaAndHandoff.ts))
- Fails the build if: resolution `!= 1080x1920`, fps `!= 30`, `pix_fmt != yuv420p`, duration outside `[15s, 38s]`, `mean_volume < -25 dB`, continuous black `> 2.0s`, or size `> 48 MB` (Telegram Bot API 50 MB cap).
- Generates `output_ready/<experiment_id>/qa_grid.png` (3x3 visual contact sheet). **Always visually inspect `qa_grid.png`** after changing framing, fonts, captions, or privacy blurs!
- Atomically appends telemetry + exact API cost breakdown to `data/experiments.json`.
- Pushes `.mp4` (`width`, `height`, `duration`, `supports_streaming=true`) + optional `cover.png` (`sendPhoto`) + HTML `<code>` 1-tap mobile copy blocks to the operator's private Telegram chat when `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` are set.

---

## 4. Live Production Learnings (TikTok Moderation, Search SEO & Distribution)

Empirical lessons validated from live TikTok Studio analytics on Reel #1 (`R001_TG_TUTORIAL_V02` → `V04`, `PT_V02`, `AR_V02`):

1. **First-Frame & Cover Moderation Rule (Avoid 0-View Holds):**
   - Opening `t = 0.00s` (via `cold_open`) or rendering `cover.png` over a swimwear/shirtless/face-heavy Instagram story frame (`t=35.6s–37.3s`) triggered an instant TikTok automated review hold (`0` views in the first 10 minutes on `V03`), whereas opening cleanly on the Telegram UI (`V02`/`V04`/`PT_V02`) cleared moderation cleanly.
   - Always keep Frame 0 and cover backgrounds clean UI/product frames (e.g., Telegram search screen or the StoryHave 3D IG logo bot card at `t=9.0s`), and avoid uploading near-duplicate cuts on the same TikTok account without setting prior duplicates to **Only Me**.
2. **TikTok Search SEO & Multilingual Demand (`35%` of Reel #1 Traffic):**
   - Reel #1 (`V02`) achieved `178` views, `5.3s` avg watch (`22%`), `8.12%` full completion, and **`3` new `@storyhave_bot` `/start` users (`~21%` full-watcher conversion / `1.84%` overall)** — proving strong product demand once viewers watch past `0:02`.
   - Over one-third of views came from high-intent TikTok Search (`instagram private viewer telegram`, `como ver historias de instagram...`, Arabic `تطبيق يخليك...`), validating both Search SEO copy + multilingual (`es`, `ar`, `pt`) localization.
3. **Geo Skew on New Accounts:**
   - Local posting skewed FYP distribution to the posting device's region (`60.2%` Sri Lanka), while global Tier-1/LATAM/MENA traffic arrived via Search. Prioritize Search SEO keywords, cross-posting to IG Reels & YouTube Shorts, and testing a zero-friction `storyhave.com` Safari web-funnel reel (`Reel #2`).

---

## 5. Phase 2 Extension Seams (Scaffolded — Keep Clean)

Do **not** couple Phase 1 stages to Python workers; extend via existing typed interfaces in [`src/providers/future/`](src/providers/future/):
- [`avatarWorker.ts`](src/providers/future/avatarWorker.ts) + [`workers/python-avatars/CONTRACT.md`](workers/python-avatars/CONTRACT.md): Modal L4 GPU HTTP workers (MuseTalk 1.5 / LatentSync 1.6 — deferred until Phase 1.5 hooks validate `>= 60%` 2s retention and `1k–5k+` views).
- [`demoRenderer.ts`](src/providers/future/demoRenderer.ts): Interchangeable B-roll sources (real phone screen recordings, filmed phone-in-hand B-roll, or Playwright/Remotion demos).
- [`layoutCompositor.ts`](src/providers/future/layoutCompositor.ts): Multi-layer layouts (`framed`, `smart-crop`, `active_roi_zoom`, `pip_avatar_bottom_right`, `split_screen_50_50`).

---

## 6. CLI Reference (`src/cli.ts`) & Common Commands

The entire pipeline runs through `npm run reel1` (executing [`src/cli.ts`](src/cli.ts)). When passing flags through `npm run`, include a standalone `--` before the flags (`npm run reel1 -- <flags>`).

### Implemented CLI Flags

| Flag | Values / Default | Behavior |
| :--- | :--- | :--- |
| `--input`, `-i` | File path *(default: largest non-empty video in `assets/input/`)* | Selects the raw `.MOV`/`.mp4` screen recording to process. |
| `--lang` | `en` *(default)*, `es`, `ar`, `pt` | Localizes VO, captions, cover, caption/hashtags, and pinned comment into target language (reuses cached timings, blurs, and sound cues). |
| `--framing` | `framed` *(default from `.env`)*, `active-roi-zoom`, `smart-crop` | Sets video framing mode: blurred backdrop (`framed`), active UI zoom-ins inside blurred backdrop (`active-roi-zoom`), or edge-to-edge vertical crop (`smart-crop`). |
| `--experiment-id` | String *(default: auto `R001_TG_TUTORIAL[_LANG]_Vxx`)* | Overrides output folder (`output_ready/<id>/`), `.mp4` filename, and ledger key in `data/experiments.json`. |
| `--script` | Path to `.json` file | Uses an explicit/edited analysis JSON instead of calling Gemini (`$0` Gemini cost). |
| `--audio` | Path to `.mp3`/`.wav` file | Uses a pre-recorded voiceover file (word-aligned automatically via `gemini-transcribe-1`). |
| `--bgm` | Audio file path or `none` | Forces a specific BGM track, or `none` to disable auto-picking from `assets/bgm/`. |
| `--force-analyze` | Boolean flag | Bypasses `cache/<hash>_analysis*.json` and calls Gemini fresh for analysis/localization. |
| `--force-tts` | Boolean flag | Bypasses `cache/tts/` and re-synthesizes every voice step. |
| `--force-normalize` | Boolean flag | Re-runs Stage 0 (CFR normalization, Gemini proxy, and raw audio extraction). |
| `--no-telegram` | Boolean flag | Skips Telegram handoff (`sendVideo`/`sendPhoto`/`sendMessage`), writing local outputs only. |
| `--no-cover` | Boolean flag | Skips custom `cover.png` generation and Telegram cover photo delivery. |
| `--dry-run` | Boolean flag | Offline `$0` FFmpeg/QA test using synthetic audio tones (skips Gemini/TTS/Telegram; pair with `--script`). |
| `--help`, `-h` | Boolean flag | Prints CLI usage summary and exits. |

### Common Workflows

```bash
# Typecheck, build, and run all deterministic unit tests (21 tests across 5 suites)
npm run typecheck
npm test
npm run build

# Default English run (auto-picks largest non-empty video in assets/input/)
npm run reel1

# Active-zone smart zooms in English, Spanish, Arabic, or Portuguese (with or without cover)
npm run reel1 -- --framing active-roi-zoom
npm run reel1 -- --lang es --framing active-roi-zoom --no-cover
npm run reel1 -- --lang ar --framing active-roi-zoom --no-cover
npm run reel1 -- --lang pt --framing active-roi-zoom --no-cover

# Iterate on copy, privacy_blurs, sound_cues, or cold_open at $0 Gemini cost
# Edit cache/<input_hash>_analysis[_lang].json (or pass --script path.json), then re-run:
npm run reel1 -- --framing active-roi-zoom --no-cover

# Process a new recording (e.g. Reel #2 Safari web funnel) locally before Telegram handoff
npm run reel1 -- --input assets/input/safari_reel2.MOV --framing active-roi-zoom --experiment-id R002_WEB_SAFARI_V01 --no-telegram

# Offline $0 end-to-end FFmpeg/QA smoke test
npm run reel1 -- --script path/to/script.json --dry-run --experiment-id SMOKE_TEST_V01
```

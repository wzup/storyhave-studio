#!/usr/bin/env node
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "./config/env.js";
import { verifyFfmpegCapabilities } from "./ffmpeg/runner.js";
import {
  FramingModeSchema,
  LanguageCodeSchema,
  type FramingMode,
  type LanguageCode,
} from "./schemas/pipeline.js";
import { runAnalyzeStage } from "./stages/analyzeVideo.js";
import { runElasticSyncStage } from "./stages/elasticSync.js";
import { runIngestStage } from "./stages/ingestVideo.js";
import { localizeAnalysis } from "./stages/localizeAnalysis.js";
import { runMasterRenderStage } from "./stages/masterRender.js";
import { runQaAndHandoffStage } from "./stages/qaAndHandoff.js";
import { runSynthesizeStage } from "./stages/synthesizeVoice.js";
import { CostTracker } from "./utils/costTracker.js";
import { nextExperimentId } from "./utils/ledger.js";

interface CliArgs {
  input?: string;
  script?: string;
  audio?: string;
  experimentId?: string;
  framing?: FramingMode;
  lang: LanguageCode;
  bgm?: string;
  forceAnalyze: boolean;
  forceTts: boolean;
  forceNormalize: boolean;
  noTelegram: boolean;
  noCover: boolean;
  dryRun: boolean;
  help: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    lang: "en",
    forceAnalyze: false,
    forceTts: false,
    forceNormalize: false,
    noTelegram: false,
    noCover: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    switch (token) {
      case "--input":
      case "-i":
        args.input = argv[++i];
        break;
      case "--script":
        args.script = argv[++i];
        break;
      case "--audio":
        args.audio = argv[++i];
        break;
      case "--experiment-id":
        args.experimentId = argv[++i];
        break;
      case "--framing":
        args.framing = FramingModeSchema.parse(argv[++i]);
        break;
      case "--lang":
        args.lang = LanguageCodeSchema.parse(argv[++i]);
        break;
      case "--bgm":
        args.bgm = argv[++i];
        break;
      case "--force-analyze":
        args.forceAnalyze = true;
        break;
      case "--force-tts":
        args.forceTts = true;
        break;
      case "--force-normalize":
        args.forceNormalize = true;
        break;
      case "--no-telegram":
        args.noTelegram = true;
        break;
      case "--no-cover":
        args.noCover = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${token}. Run with --help for usage.`);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`
storyhave-studio — Headless Short-Form Video Production Engine

Usage:
  npm run reel1 -- [options]

Options:
  --input, -i <path>         Raw iPhone screen recording (.MOV/.mp4). Defaults to largest video in assets/input/
  --script <path.json>       Use a pre-written or edited analysis JSON (skips Gemini API call)
  --audio <path.mp3|wav>     Use a pre-recorded voiceover file (aligned via gemini-transcribe-1)
  --framing <mode>           framed | active-roi-zoom | smart-crop
  --lang <code>              Output language: en (default) | es | ar | pt
  --bgm <path|none>          Explicit background track path, or "none" to disable assets/bgm auto-pick
  --experiment-id <id>       Custom experiment ID (default: auto R001_TG_TUTORIAL_Vxx)
  --force-analyze            Bypass disk cache and re-run Gemini analysis / localization
  --force-tts                Bypass per-step TTS cache and re-synthesize audio
  --force-normalize          Re-run Stage 0 CFR normalization & Gemini proxy generation
  --no-telegram              Skip Telegram mobile handoff even if credentials are set
  --no-cover                 Skip custom cover image generation and Telegram cover photo
  --dry-run                  Offline synthetic voiceover test ($0 API cost; requires --script)
  --help, -h                 Show this help message
`);
}

async function resolveDefaultInput(): Promise<string> {
  const inputDir = path.resolve("assets/input");
  const entries = await readdir(inputDir);
  const candidates: Array<{ fullPath: string; size: number }> = [];

  for (const name of entries) {
    if (!/\.(mov|mp4|m4v|mkv)$/i.test(name)) continue;
    const fullPath = path.join(inputDir, name);
    const info = await stat(fullPath);
    if (info.size > 0) {
      candidates.push({ fullPath, size: info.size });
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `No non-empty video file found in assets/input/. Pass --input <path> or place a recording in assets/input/.`
    );
  }
  candidates.sort((a, b) => b.size - a.size);
  return candidates[0]!.fullPath;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const costTracker = new CostTracker();

  console.log("🚀 storyhave-studio — Preflight checking FFmpeg capabilities...");
  await verifyFfmpegCapabilities(config.FFMPEG_PATH, config.FFPROBE_PATH);

  const inputPath = args.input ? path.resolve(args.input) : await resolveDefaultInput();
  const framingMode: FramingMode = args.framing ?? config.VIDEO_FRAMING_MODE;
  const idPrefix =
    args.lang === "en" ? "R001_TG_TUTORIAL" : `R001_TG_TUTORIAL_${args.lang.toUpperCase()}`;
  const experimentId = args.experimentId ?? (await nextExperimentId(idPrefix));

  console.log(`🎬 Experiment: ${experimentId}`);
  console.log(`📹 Input:      ${path.relative(process.cwd(), inputPath)}`);
  console.log(`🖼️  Framing:    ${framingMode} | 🌐 Language: ${args.lang}`);

  // Stage 0: Ingest & CFR Normalization
  console.log("\n[Stage 0] Ingesting & normalizing to 30fps CFR SDR...");
  const ingest = await runIngestStage({
    inputPath,
    config,
    forceNormalize: args.forceNormalize,
  });
  console.log(
    `  ✓ ${ingest.cached ? "Cache hit" : "Normalized"} | Raw ${ingest.rawProbe.width}x${ingest.rawProbe.height} (${ingest.rawProbe.avgFrameRate.toFixed(1)}fps${ingest.rawProbe.isVfr ? " VFR" : ""}) -> CFR 30fps (${ingest.cfrProbe.durationSec.toFixed(2)}s)`
  );

  // Stage 1: Multimodal Analysis & Scripting (+ Optional Localization)
  console.log("\n[Stage 1] Detecting workflow steps & generating TikTok-safe copy...");
  const { analysis: baseAnalysis, cached: analysisCached, modelUsed, lintWarnings } =
    await runAnalyzeStage({
      ingest,
      config,
      costTracker,
      forceAnalyze: args.forceAnalyze,
      scriptOverridePath: args.script,
    });
  console.log(
    `  ✓ ${analysisCached ? "Loaded cached/override" : `Analyzed via ${modelUsed}`} | ${baseAnalysis.steps.length} steps | Hook: "${baseAnalysis.hook_banner_text}"`
  );
  for (const w of lintWarnings) console.warn(`  ⚠ ${w}`);

  let analysis = baseAnalysis;
  if (args.lang !== "en") {
    console.log(`\n[Stage 1b] Localizing script, SEO tags & custom cover into "${args.lang}"...`);
    const localized = await localizeAnalysis({
      baseAnalysis,
      inputHash: ingest.inputHash,
      targetLanguage: args.lang,
      config,
      costTracker,
      forceLocalize: args.forceAnalyze,
    });
    analysis = localized.analysis;
    console.log(
      `  ✓ ${localized.cached ? "Loaded cached localization" : "Localized via Gemini"} | Hook: "${analysis.hook_banner_text}"`
    );
  }

  // Stage 2: Expressive TTS & Exact Word Timestamps
  console.log("\n[Stage 2] Synthesizing expressive voiceover & word timestamps...");
  const synthesized = await runSynthesizeStage({
    analysis,
    config,
    costTracker,
    preRecordedAudioPath: args.audio,
    dryRun: args.dryRun,
    forceTts: args.forceTts,
  });
  const totalVoiceSec = synthesized.reduce((sum, s) => sum + s.durationSec, 0);
  const cachedSteps = synthesized.filter((s) => s.cached).length;
  console.log(
    `  ✓ ${synthesized.length} steps ready (${cachedSteps} cached) | Total speech: ${totalVoiceSec.toFixed(2)}s`
  );

  // Stage 3: Frame-Snapped Elastic Video-to-Audio Sync
  console.log("\n[Stage 3] Computing 3-zone elastic warp & rendering frame-exact segments...");
  const segments = await runElasticSyncStage({
    analysis,
    synthesizedSteps: synthesized,
    ingest,
    framingMode,
    config,
  });
  for (const seg of segments) {
    const extras = [
      seg.step === 1 && analysis.cold_open ? "cold-open" : null,
      framingMode === "active-roi-zoom" ? "roi-zoom" : null,
    ]
      .filter(Boolean)
      .join(",");
    console.log(
      `  • Step ${seg.step} [${seg.plan.mode}${extras ? `:${extras}` : ""}] ${seg.plan.rawVideoDurationSec.toFixed(2)}s -> ${seg.plan.targetDurationSec.toFixed(2)}s (${seg.plan.targetFrames}f, R=${seg.plan.speedRatio.toFixed(2)}x)`
    );
    for (const w of seg.plan.warnings) console.warn(`    ⚠ ${w}`);
  }

  // Stage 4: Single-Pass Master Render, ASS Safe-Zone Captions, Cover, -14 LUFS & Entropy
  console.log("\n[Stage 4] Mastering 1080x1920 30fps reel + custom cover + ASS captions + -14 LUFS audio...");
  const outputDir = path.resolve("output_ready", experimentId);
  const outputVideoPath = path.join(outputDir, `${experimentId}.mp4`);
  const bgmOpt = args.bgm === "none" ? null : args.bgm;

  const mastered = await runMasterRenderStage({
    experimentId,
    ingest,
    analysis,
    synthesizedSteps: synthesized,
    segments,
    framingMode,
    config,
    outputVideoPath,
    bgmPath: bgmOpt,
    skipCover: args.noCover,
  });
  console.log(
    `  ✓ Rendered ${path.relative(process.cwd(), mastered.outputVideoPath)} (BGM: ${mastered.bgmTrack ?? "none — ready for native TikTok sound"})`
  );
  if (mastered.coverImagePath) {
    console.log(`  🖼️  Custom Cover: ${path.relative(process.cwd(), mastered.coverImagePath)}`);
  }

  // Stage 5: Automated QA Gate, Telemetry & Telegram Handoff
  console.log("\n[Stage 5] Running automated QA gate, ledger update & handoff...");
  const cost = costTracker.snapshot();
  const handoff = await runQaAndHandoffStage({
    experimentId,
    inputFile: path.relative(process.cwd(), inputPath),
    ingest,
    analysis,
    outputVideoPath,
    coverImagePath: mastered.coverImagePath,
    framingMode,
    bgmTrack: mastered.bgmTrack,
    cost,
    config,
    skipTelegram: args.noTelegram || args.dryRun,
  });

  console.log(
    `  ✓ QA PASSED | ${handoff.qa.width}x${handoff.qa.height} @ ${handoff.qa.fps}fps (${handoff.qa.pixFmt}) | ${handoff.qa.durationSec.toFixed(2)}s | ${(handoff.qa.fileSizeBytes / 1024 / 1024).toFixed(2)} MB | Mean Vol: ${handoff.qa.meanVolumeDb?.toFixed(1)} dB`
  );
  for (const w of handoff.qa.warnings) console.warn(`  ⚠ ${w}`);
  console.log(
    `  💰 Estimated API Cost: $${cost.totalUsd.toFixed(4)} (Gemini $${cost.geminiUsd.toFixed(4)}, TTS $${cost.ttsUsd.toFixed(4)}, Align $${cost.alignmentUsd.toFixed(4)})`
  );
  console.log(`  📦 Package Ready: ${path.relative(process.cwd(), outputDir)}/`);
  if (handoff.qa.contactSheetPath) {
    console.log(`  🖼️  QA Contact Sheet: ${path.relative(process.cwd(), handoff.qa.contactSheetPath)}`);
  }
  console.log(
    `  📲 Telegram Handoff: ${handoff.telegramDelivered ? "Delivered!" : "Skipped (configure TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID in .env to enable)"}`
  );
}

main().catch((err: unknown) => {
  console.error("\n❌ Pipeline failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

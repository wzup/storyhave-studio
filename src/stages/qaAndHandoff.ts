import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { probeVideo, runFfmpeg, spawnProcess } from "../ffmpeg/runner.js";
import type {
  AnalysisResult,
  CostBreakdown,
  ExperimentRecord,
  FramingMode,
  IngestResult,
  QaReport,
} from "../schemas/pipeline.js";
import { appendExperiment } from "../utils/ledger.js";
import { pushReelToTelegram } from "../utils/telegram.js";

const TELEGRAM_MAX_BYTES = 48 * 1024 * 1024; // 48MB safe margin under Telegram's 50MB Bot API cap

export interface QaAndHandoffOptions {
  experimentId: string;
  inputFile: string;
  ingest: IngestResult;
  analysis: AnalysisResult;
  outputVideoPath: string;
  coverImagePath?: string | null;
  framingMode: FramingMode;
  bgmTrack: string | null;
  cost: CostBreakdown;
  config: AppConfig;
  skipTelegram?: boolean;
  minDurationSec?: number;
  maxDurationSec?: number;
}

export interface QaAndHandoffResult {
  qa: QaReport;
  copyTextPath: string;
  telegramDelivered: boolean;
  record: ExperimentRecord;
}

async function analyzeAudioLevels(
  ffmpegPath: string,
  videoPath: string
): Promise<{ meanVolumeDb: number | null; maxVolumeDb: number | null }> {
  const res = await spawnProcess(ffmpegPath, [
    "-hide_banner",
    "-i",
    videoPath,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const meanMatch = /mean_volume:\s*(-?[0-9.]+)\s*dB/.exec(res.stderr);
  const maxMatch = /max_volume:\s*(-?[0-9.]+)\s*dB/.exec(res.stderr);
  return {
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : null,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : null,
  };
}

async function detectVisualAnomalies(
  ffmpegPath: string,
  videoPath: string
): Promise<{ maxBlackDurationSec: number; maxFreezeDurationSec: number }> {
  const res = await spawnProcess(ffmpegPath, [
    "-hide_banner",
    "-i",
    videoPath,
    "-vf",
    "blackdetect=d=1.2:pix_th=0.05,freezedetect=n=0.002:d=2.5",
    "-an",
    "-f",
    "null",
    "-",
  ]);

  let maxBlack = 0;
  let maxFreeze = 0;
  for (const line of res.stderr.split("\n")) {
    const b = /black_duration:([0-9.]+)/.exec(line);
    if (b) maxBlack = Math.max(maxBlack, Number(b[1]));
    const f = /freeze_duration:\s*([0-9.]+)/.exec(line);
    if (f) maxFreeze = Math.max(maxFreeze, Number(f[1]));
  }
  return { maxBlackDurationSec: maxBlack, maxFreezeDurationSec: maxFreeze };
}

async function generateContactSheet(
  ffmpegPath: string,
  videoPath: string,
  durationSec: number,
  outPath: string
): Promise<string> {
  // Sample 9 evenly spaced frames starting near t=0.5s (captures Hook Banner + all workflow steps)
  const interval = Math.max(0.5, (durationSec - 0.6) / 8.5);
  await runFfmpeg(ffmpegPath, [
    "-i",
    videoPath,
    "-vf",
    `fps=1/${interval.toFixed(4)},scale=360:640:flags=lanczos,tile=3x3:padding=8:margin=8:color=0x111111`,
    "-frames:v",
    "1",
    outPath,
  ]);
  return outPath;
}

function formatCopyTextFile(analysis: AnalysisResult, experimentId: string): string {
  return [
    `EXPERIMENT: ${experimentId}`,
    `HOOK BANNER (0.0s-2.2s): ${analysis.hook_banner_text}`,
    ``,
    `=== TIKTOK / REELS CAPTION ===`,
    analysis.tiktok_caption,
    ``,
    `=== HASHTAGS ===`,
    analysis.hashtags.join(" "),
    ``,
    `=== PINNED COMMENT ===`,
    analysis.pinned_comment,
    ``,
    `=== VOICEOVER SCRIPT ===`,
    ...analysis.steps.map(
      (s) => `Step ${s.step} [${s.vid_start.toFixed(1)}s-${s.vid_end.toFixed(1)}s]: ${s.vo_line}`
    ),
    ``,
  ].join("\n");
}

/**
 * Stage 5: Automated QA Gate, 3x3 Visual Contact Sheet, Copy Package,
 * Experiment Telemetry Ledger, and Optional Telegram Mobile Handoff.
 */
export async function runQaAndHandoffStage(
  options: QaAndHandoffOptions
): Promise<QaAndHandoffResult> {
  const {
    experimentId,
    inputFile,
    ingest,
    analysis,
    outputVideoPath,
    framingMode,
    bgmTrack,
    cost,
    config,
    skipTelegram = false,
    minDurationSec = 15,
    maxDurationSec = 38,
  } = options;

  const probe = await probeVideo(config.FFPROBE_PATH, outputVideoPath);
  const { meanVolumeDb, maxVolumeDb } = await analyzeAudioLevels(
    config.FFMPEG_PATH,
    outputVideoPath
  );
  const { maxBlackDurationSec, maxFreezeDurationSec } = await detectVisualAnomalies(
    config.FFMPEG_PATH,
    outputVideoPath
  );

  const failures: string[] = [];
  const warnings: string[] = [];

  if (probe.width !== 1080 || probe.height !== 1920) {
    failures.push(`Resolution must be 1080x1920, got ${probe.width}x${probe.height}`);
  }
  if (Math.abs(probe.avgFrameRate - 30) > 0.25) {
    failures.push(`FPS must be 30, got ${probe.avgFrameRate.toFixed(2)}`);
  }
  if (probe.pixFmt !== "yuv420p") {
    failures.push(`Pixel format must be yuv420p, got ${probe.pixFmt}`);
  }
  if (probe.durationSec < minDurationSec || probe.durationSec > maxDurationSec) {
    failures.push(
      `Duration ${probe.durationSec.toFixed(2)}s outside allowed range [${minDurationSec}s, ${maxDurationSec}s]`
    );
  }
  if (meanVolumeDb === null || meanVolumeDb < -25) {
    failures.push(
      `Mean audio volume ${meanVolumeDb === null ? "missing" : `${meanVolumeDb.toFixed(1)} dB`} is below -25 dB threshold (silent/broken audio)`
    );
  }
  if (maxVolumeDb !== null && maxVolumeDb > -0.05) {
    warnings.push(`Audio peak ${maxVolumeDb.toFixed(2)} dB is near digital clipping (0 dB).`);
  }
  if (probe.fileSizeBytes > TELEGRAM_MAX_BYTES) {
    failures.push(
      `Output size ${(probe.fileSizeBytes / 1024 / 1024).toFixed(1)} MB exceeds 48 MB Telegram Bot API limit`
    );
  }
  if (maxBlackDurationSec > 2.0) {
    failures.push(`Detected ${maxBlackDurationSec.toFixed(2)}s continuous black frames`);
  }
  if (maxFreezeDurationSec > 3.5) {
    warnings.push(`Detected ${maxFreezeDurationSec.toFixed(2)}s static frame freeze`);
  }
  if (cost.totalUsd > config.MAX_COST_PER_REEL_USD) {
    warnings.push(
      `Estimated cost $${cost.totalUsd.toFixed(4)} exceeded budget cap $${config.MAX_COST_PER_REEL_USD.toFixed(2)}`
    );
  }

  const outDir = path.dirname(outputVideoPath);
  const contactSheetPath = await generateContactSheet(
    config.FFMPEG_PATH,
    outputVideoPath,
    probe.durationSec,
    path.join(outDir, "qa_grid.png")
  ).catch(() => null);

  const qa: QaReport = {
    passed: failures.length === 0,
    failures,
    warnings,
    width: probe.width,
    height: probe.height,
    fps: Number(probe.avgFrameRate.toFixed(2)),
    pixFmt: probe.pixFmt,
    durationSec: Number(probe.durationSec.toFixed(3)),
    fileSizeBytes: probe.fileSizeBytes,
    meanVolumeDb,
    maxVolumeDb,
    maxBlackDurationSec,
    maxFreezeDurationSec,
    contactSheetPath,
  };

  const copyTextPath = path.join(outDir, "copy.txt");
  await writeFile(copyTextPath, formatCopyTextFile(analysis, experimentId), "utf8");

  let telegramDelivered = false;
  if (qa.passed && !skipTelegram && config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID) {
    await pushReelToTelegram({
      botToken: config.TELEGRAM_BOT_TOKEN,
      chatId: config.TELEGRAM_CHAT_ID,
      videoPath: outputVideoPath,
      coverImagePath: options.coverImagePath ?? null,
      experimentId,
      width: probe.width,
      height: probe.height,
      durationSec: probe.durationSec,
      caption: analysis.tiktok_caption,
      hashtags: analysis.hashtags,
      pinnedComment: analysis.pinned_comment,
      costUsd: cost.totalUsd,
    });
    telegramDelivered = true;
  }

  const record: ExperimentRecord = {
    experimentId,
    createdAt: new Date().toISOString(),
    inputFile,
    inputHash: ingest.inputHash,
    outputVideoPath,
    copyTextPath,
    contactSheetPath,
    coverImagePath: options.coverImagePath ?? null,
    language: analysis.language ?? "en",
    hookBannerText: analysis.hook_banner_text,
    ctaTarget: "storyhave_bot",
    geminiModel: config.GEMINI_MODEL,
    ttsProvider: config.TTS_PROVIDER,
    framingMode,
    bgmTrack,
    rawDurationSec: Number(ingest.rawProbe.durationSec.toFixed(3)),
    finalDurationSec: Number(probe.durationSec.toFixed(3)),
    compressionRatio: Number((ingest.rawProbe.durationSec / probe.durationSec).toFixed(3)),
    qa,
    cost,
    telegramDelivered,
    manualPerformance: {
      tiktokUrl: null,
      views24h: null,
      avgWatchSec: null,
      completionRatePct: null,
      botStarts24h: null,
    },
  };

  await appendExperiment(record);

  if (!qa.passed) {
    throw new Error(`QA Gate FAILED for ${experimentId}:\n  - ${failures.join("\n  - ")}`);
  }

  return { qa, copyTextPath, telegramDelivered, record };
}

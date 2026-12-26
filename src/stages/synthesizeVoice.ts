import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { requireEnvKey, type AppConfig } from "../config/env.js";
import { detectEdgeSilence, probeAudioDuration, runFfmpeg } from "../ffmpeg/runner.js";
import { GeminiTranscribeAligner } from "../providers/alignment/geminiTranscribe.js";
import {
  createFishFallbackProvider,
  createTtsProvider,
  isTtsQuotaOrPaymentError,
} from "../providers/tts/index.js";
import {
  applyTokenLock,
  prepareTtsText,
  shiftWordTimestamps,
} from "../providers/tts/types.js";
import {
  SynthesizedStepSchema,
  type AnalysisResult,
  type SynthesizedStep,
  type WordTimestamp,
} from "../schemas/pipeline.js";
import type { CostTracker } from "../utils/costTracker.js";
import { shortHash } from "../utils/hash.js";

export interface SynthesizeStageOptions {
  analysis: AnalysisResult;
  config: AppConfig;
  costTracker: CostTracker;
  /** Optional user-supplied pre-recorded voiceover file (--audio) */
  preRecordedAudioPath?: string;
  /** Offline synthetic voiceover mode for $0 local pipeline testing (--dry-run) */
  dryRun?: boolean;
  forceTts?: boolean;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function buildSyntheticWords(displayText: string, durationSec: number): WordTimestamp[] {
  const tokens = displayText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalWeight = tokens.reduce((sum, t) => sum + Math.max(2, t.length), 0);
  const words: WordTimestamp[] = [];
  let cursor = 0.04;
  const usable = Math.max(0.2, durationSec - 0.08);

  for (const token of tokens) {
    const share = (Math.max(2, token.length) / totalWeight) * usable;
    const start = Number(cursor.toFixed(4));
    const end = Number(Math.min(durationSec, cursor + Math.max(0.06, share - 0.02)).toFixed(4));
    words.push({ word: token, start, end });
    cursor += share;
  }
  return words;
}

/**
 * Generates clean spoken-cadence offline audio bursts for --dry-run testing
 * so the full FFmpeg sync/mastering/QA pipeline can be verified at $0 API cost.
 */
async function synthesizeDryRunSteps(
  analysis: AnalysisResult,
  config: AppConfig,
  ttsCacheDir: string
): Promise<SynthesizedStep[]> {
  const out: SynthesizedStep[] = [];
  for (const step of analysis.steps) {
    const wordCount = step.vo_line.trim().split(/\s+/).filter(Boolean).length;
    // Realistic UGC speaking pace (~2.9 words/sec)
    const targetDur = Number(Math.max(1.2, wordCount / 2.9).toFixed(3));
    const audioPath = path.join(ttsCacheDir, `dryrun_step_${step.step}.wav`);
    const freq = 220 + step.step * 28;

    await runFfmpeg(config.FFMPEG_PATH, [
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freq}:duration=${targetDur}:sample_rate=48000`,
      "-af",
      "volume=-14dB,afade=t=in:st=0:d=0.03,afade=t=out:st=" +
        Math.max(0.05, targetDur - 0.04).toFixed(3) +
        ":d=0.03",
      "-ar",
      "48000",
      "-ac",
      "2",
      audioPath,
    ]);

    const measured = await probeAudioDuration(config.FFPROBE_PATH, audioPath);
    out.push({
      step: step.step,
      audioPath,
      durationSec: measured,
      words: buildSyntheticWords(step.vo_line, measured),
      ttsText: prepareTtsText(step.vo_line),
      displayText: step.vo_line,
      cached: false,
      charsBilled: 0,
      alignmentSource: "synthetic",
    });
  }
  return out;
}

/**
 * Splits a pre-recorded full voiceover (--audio <path.mp3>) proportionally across
 * steps aligned via gemini-transcribe-1 word timestamps.
 */
async function slicePreRecordedAudio(
  audioInputPath: string,
  analysis: AnalysisResult,
  config: AppConfig,
  costTracker: CostTracker,
  ttsCacheDir: string
): Promise<SynthesizedStep[]> {
  const resolved = path.resolve(audioInputPath);
  const fullWav = path.join(ttsCacheDir, `prerecorded_${shortHash(resolved)}.wav`);
  await runFfmpeg(config.FFMPEG_PATH, ["-i", resolved, "-ar", "48000", "-ac", "2", fullWav]);

  const totalDur = await probeAudioDuration(config.FFPROBE_PATH, fullWav);
  const geminiKey = requireEnvKey(
    config.GEMINI_API_KEY,
    "GEMINI_API_KEY",
    "aligning pre-recorded --audio voiceover via gemini-transcribe-1"
  );
  const aligner = new GeminiTranscribeAligner(geminiKey, costTracker);
  const allWords = await aligner.align({
    audioPath: fullWav,
    mimeType: "audio/wav",
    expectedDisplayText: analysis.steps.map((s) => s.vo_line).join(" "),
  });

  // Partition aligned words across steps proportionally by expected step word counts
  const stepWordCounts = analysis.steps.map(
    (s) => Math.max(1, s.vo_line.trim().split(/\s+/).filter(Boolean).length)
  );
  const totalExpected = stepWordCounts.reduce((a, b) => a + b, 0);

  const results: SynthesizedStep[] = [];
  let wordIdx = 0;

  for (let i = 0; i < analysis.steps.length; i++) {
    const step = analysis.steps[i]!;
    const isLast = i === analysis.steps.length - 1;
    const shareCount = isLast
      ? allWords.length - wordIdx
      : Math.max(1, Math.round((stepWordCounts[i]! / totalExpected) * allWords.length));

    const sliceWords = allWords.slice(wordIdx, Math.min(allWords.length, wordIdx + shareCount));
    wordIdx += sliceWords.length;

    const segStart =
      i === 0
        ? Math.max(0, (sliceWords[0]?.start ?? 0) - 0.03)
        : Math.max(0, (sliceWords[0]?.start ?? (i / analysis.steps.length) * totalDur) - 0.02);
    const segEnd = isLast
      ? Math.min(totalDur, (sliceWords[sliceWords.length - 1]?.end ?? totalDur) + 0.05)
      : Math.min(
          totalDur,
          (sliceWords[sliceWords.length - 1]?.end ?? ((i + 1) / analysis.steps.length) * totalDur) +
            0.03
        );

    const stepWav = path.join(ttsCacheDir, `prerecorded_step_${step.step}.wav`);
    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      fullWav,
      "-af",
      `atrim=start=${segStart.toFixed(4)}:end=${Math.max(segStart + 0.2, segEnd).toFixed(4)},asetpts=PTS-STARTPTS`,
      "-ar",
      "48000",
      "-ac",
      "2",
      stepWav,
    ]);

    const measuredDur = await probeAudioDuration(config.FFPROBE_PATH, stepWav);
    const shifted = shiftWordTimestamps(sliceWords, segStart, measuredDur);

    results.push({
      step: step.step,
      audioPath: stepWav,
      durationSec: measuredDur,
      words: applyTokenLock(shifted, step.vo_line),
      ttsText: prepareTtsText(step.vo_line),
      displayText: step.vo_line,
      cached: false,
      charsBilled: 0,
      alignmentSource: "gemini-transcribe-1",
    });
  }

  return results;
}

/**
 * Stage 2: Segmented Expressive TTS & Exact Word Timestamps.
 * - Preserves cross-step prosody continuity via previous_text/next_text + locked seed.
 * - Uses timestamp-safe exact trimming (atrim + offset subtraction) instead of destructive
 *   silenceremove so ElevenLabs word timestamps never drift out of sync.
 * - Automatically falls back to gemini-transcribe-1 alignment when using Fish Audio or --audio.
 */
export async function runSynthesizeStage(
  options: SynthesizeStageOptions
): Promise<SynthesizedStep[]> {
  const { analysis, config, costTracker, preRecordedAudioPath, dryRun = false, forceTts = false } =
    options;

  const ttsCacheDir = path.resolve("cache/tts");
  await mkdir(ttsCacheDir, { recursive: true });

  if (dryRun) {
    return synthesizeDryRunSteps(analysis, config, ttsCacheDir);
  }

  if (preRecordedAudioPath) {
    return slicePreRecordedAudio(preRecordedAudioPath, analysis, config, costTracker, ttsCacheDir);
  }

  const language = analysis.language ?? "en";
  let provider = createTtsProvider(config, language);
  const fallbackProvider =
    provider.name === "elevenlabs" ? createFishFallbackProvider(config) : null;
  const preparedLines = analysis.steps.map((s) => prepareTtsText(s.vo_line));
  const sessionSeed = 4217; // Consistent seed keeps tone/energy steady across all 7 steps
  const results: SynthesizedStep[] = [];

  for (let i = 0; i < analysis.steps.length; i++) {
    const step = analysis.steps[i]!;
    const ttsText = preparedLines[i]!;
    const previousText = i > 0 ? preparedLines[i - 1] : undefined;
    const nextText = i < preparedLines.length - 1 ? preparedLines[i + 1] : undefined;

    const makeCacheKey = (voiceKey: string) =>
      shortHash(
        JSON.stringify({
          voice: voiceKey,
          language,
          ttsText,
          displayText: step.vo_line,
          previousText: previousText ?? "",
          nextText: nextText ?? "",
          seed: sessionSeed,
        }),
        16
      );

    let cacheKey = makeCacheKey(provider.voiceCacheKey);
    let metaPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}.json`);
    let wavPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}.wav`);

    if (!forceTts && (await fileExists(metaPath)) && (await fileExists(wavPath))) {
      const cached = SynthesizedStepSchema.parse(JSON.parse(await readFile(metaPath, "utf8")));
      results.push({ ...cached, cached: true, charsBilled: 0 });
      continue;
    }

    let synth;
    try {
      synth = await provider.synthesize({
        ttsText,
        displayText: step.vo_line,
        previousText,
        nextText,
        seed: sessionSeed,
      });
    } catch (err) {
      if (fallbackProvider && provider.name === "elevenlabs" && isTtsQuotaOrPaymentError(err)) {
        console.warn(
          `  ⚠ ElevenLabs free quota/billing limit reached — automatically switching to Fish Audio + gemini-transcribe-1 alignment.`
        );
        provider = fallbackProvider;
        cacheKey = makeCacheKey(provider.voiceCacheKey);
        metaPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}.json`);
        wavPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}.wav`);

        if (!forceTts && (await fileExists(metaPath)) && (await fileExists(wavPath))) {
          const cached = SynthesizedStepSchema.parse(JSON.parse(await readFile(metaPath, "utf8")));
          results.push({ ...cached, cached: true, charsBilled: 0 });
          continue;
        }

        synth = await provider.synthesize({
          ttsText,
          displayText: step.vo_line,
          previousText,
          nextText,
          seed: sessionSeed,
        });
      } else {
        throw err;
      }
    }
    costTracker.recordTtsUsage(provider.name, synth.charsBilled);

    const rawAudioPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}_raw.${synth.format}`);
    const rawWavPath = path.join(ttsCacheDir, `step_${step.step}_${cacheKey}_raw.wav`);
    await writeFile(rawAudioPath, synth.audioBuffer);

    // Decode to clean 48kHz stereo WAV before exact measurement & trimming
    await runFfmpeg(config.FFMPEG_PATH, ["-i", rawAudioPath, "-ar", "48000", "-ac", "2", rawWavPath]);
    const rawDuration = await probeAudioDuration(config.FFPROBE_PATH, rawWavPath);

    let finalWords: WordTimestamp[];
    let alignmentSource: "native" | "gemini-transcribe-1";

    if (synth.words && synth.words.length > 0) {
      // Exact timestamp-safe trim: trim based on first/last spoken character + safety padding,
      // then subtract exact trimStart from every word timestamp (0ms subtitle drift).
      const firstStart = synth.words[0]!.start;
      const lastEnd = synth.words[synth.words.length - 1]!.end;
      const trimStart = Number(Math.max(0, firstStart - 0.03).toFixed(4));
      const trimEnd = Number(Math.min(rawDuration, lastEnd + 0.05).toFixed(4));

      await runFfmpeg(config.FFMPEG_PATH, [
        "-i",
        rawWavPath,
        "-af",
        `atrim=start=${trimStart}:end=${Math.max(trimStart + 0.15, trimEnd)},asetpts=PTS-STARTPTS`,
        "-ar",
        "48000",
        "-ac",
        "2",
        wavPath,
      ]);

      const trimmedDur = await probeAudioDuration(config.FFPROBE_PATH, wavPath);
      finalWords = shiftWordTimestamps(synth.words, trimStart, trimmedDur);
      alignmentSource = "native";
    } else {
      // Non-timestamp TTS (e.g., Fish Audio): trim dead edges first, then run verbatim alignment
      const { trimStart, trimEnd } = await detectEdgeSilence(
        config.FFMPEG_PATH,
        rawWavPath,
        rawDuration
      );
      await runFfmpeg(config.FFMPEG_PATH, [
        "-i",
        rawWavPath,
        "-af",
        `atrim=start=${trimStart}:end=${Math.max(trimStart + 0.15, trimEnd)},asetpts=PTS-STARTPTS`,
        "-ar",
        "48000",
        "-ac",
        "2",
        wavPath,
      ]);

      const geminiKey = requireEnvKey(
        config.GEMINI_API_KEY,
        "GEMINI_API_KEY",
        `aligning ${provider.name} TTS audio via gemini-transcribe-1`
      );
      const aligner = new GeminiTranscribeAligner(geminiKey, costTracker);
      finalWords = await aligner.align({
        audioPath: wavPath,
        mimeType: "audio/wav",
        expectedDisplayText: step.vo_line,
      });
      alignmentSource = "gemini-transcribe-1";
    }

    const durationSec = await probeAudioDuration(config.FFPROBE_PATH, wavPath);
    const stepRecord: SynthesizedStep = {
      step: step.step,
      audioPath: wavPath,
      durationSec,
      words: applyTokenLock(finalWords, step.vo_line),
      ttsText,
      displayText: step.vo_line,
      cached: false,
      charsBilled: synth.charsBilled,
      alignmentSource,
    };

    await writeFile(metaPath, JSON.stringify(stepRecord, null, 2) + "\n", "utf8");
    results.push(stepRecord);
  }

  return results;
}

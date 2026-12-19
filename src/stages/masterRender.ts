import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { generateAssSubtitles } from "../ffmpeg/assGenerator.js";
import {
  buildMasterVideoChain,
  generateEntropyParams,
  parseLoudnormStats,
} from "../ffmpeg/filters.js";
import { runFfmpeg } from "../ffmpeg/runner.js";
import type {
  AnalysisResult,
  FramingMode,
  RenderedSegment,
  SynthesizedStep,
  WordTimestamp,
} from "../schemas/pipeline.js";
import { shortHash } from "../utils/hash.js";

export interface MasterRenderOptions {
  experimentId: string;
  analysis: AnalysisResult;
  synthesizedSteps: SynthesizedStep[];
  segments: RenderedSegment[];
  framingMode: FramingMode;
  config: AppConfig;
  outputVideoPath: string;
  bgmPath?: string | null;
}

export interface MasterRenderOutput {
  outputVideoPath: string;
  assFilePath: string;
  bgmTrack: string | null;
  totalDurationTargetSec: number;
}

async function discoverBgmTrack(explicitBgm?: string | null): Promise<string | null> {
  if (explicitBgm === null) return null;
  if (explicitBgm) return path.resolve(explicitBgm);

  const bgmDir = path.resolve("assets/bgm");
  try {
    const files = await readdir(bgmDir);
    const audioFiles = files.filter((f) => /\.(mp3|wav|m4a|aac|flac)$/i.test(f)).sort();
    if (audioFiles.length === 0) return null;
    const chosen = audioFiles[Math.floor(Math.random() * audioFiles.length)]!;
    return path.join(bgmDir, chosen);
  } catch {
    return null;
  }
}

function buildConcatList(filePaths: string[]): string {
  return filePaths.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join("\n") + "\n";
}

/**
 * Stage 4: Single-Pass Mastering, Safe-Zone ASS Captions, 2-Pass Linear -14 LUFS
 * Audio Mastering, Optional Sidechain BGM Ducking, and Perceptual Anti-Duplicate Entropy.
 */
export async function runMasterRenderStage(
  options: MasterRenderOptions
): Promise<MasterRenderOutput> {
  const {
    experimentId,
    analysis,
    synthesizedSteps,
    segments,
    framingMode,
    config,
    outputVideoPath,
  } = options;

  const workDir = path.resolve("cache/master", experimentId);
  await mkdir(workDir, { recursive: true });
  await mkdir(path.dirname(outputVideoPath), { recursive: true });

  // 1. Assemble global word-level timestamps using exact cumulative frame-snapped offsets
  const globalWords: WordTimestamp[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const synth = synthesizedSteps[i]!;
    const offset = seg.plan.cumulativeStartSec;
    for (const w of synth.words) {
      globalWords.push({
        word: w.word,
        start: Number((offset + w.start).toFixed(4)),
        end: Number((offset + w.end).toFixed(4)),
      });
    }
  }

  const totalDurationTargetSec = Number(
    segments.reduce((sum, s) => sum + s.plan.targetDurationSec, 0).toFixed(4)
  );

  // 2. Generate Dual Safe-Zone ASS subtitle + opening Hook Banner script
  const assContent = generateAssSubtitles({
    words: globalWords,
    hookBannerText: analysis.hook_banner_text,
    hookBannerDurationSec: Math.min(2.2, totalDurationTargetSec * 0.15),
    fontName: "Montserrat ExtraBold",
    wordsPerPhrase: 3,
  });
  const assFilePath = path.join(workDir, `${shortHash(assContent)}.ass`);
  await writeFile(assFilePath, assContent, "utf8");

  // 3. Concatenate frame-exact audio & video segment lists
  const audioListPath = path.join(workDir, "audio_concat.txt");
  const videoListPath = path.join(workDir, "video_concat.txt");
  await writeFile(audioListPath, buildConcatList(segments.map((s) => s.audioPath)), "utf8");
  await writeFile(videoListPath, buildConcatList(segments.map((s) => s.videoPath)), "utf8");

  const concatVoicePath = path.join(workDir, "voice_concat.wav");
  await runFfmpeg(config.FFMPEG_PATH, [
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    audioListPath,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    concatVoicePath,
  ]);

  // 4. Audio Pre-Bus (highpass + voice compressor + optional BGM sidechain ducking)
  const bgmTrackPath = await discoverBgmTrack(options.bgmPath);
  const preMasterAudioPath = path.join(workDir, "audio_premaster.wav");

  if (bgmTrackPath) {
    const duckFilter = [
      "[0:a]highpass=f=85,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=120:makeup=2,asplit=2[vo_main][vo_sc]",
      "[1:a]volume=0.14,aloop=loop=-1:size=2e+09,atrim=0:" +
        totalDurationTargetSec.toFixed(4) +
        ",asetpts=PTS-STARTPTS[bgm_loop]",
      "[bgm_loop][vo_sc]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=250[bgm_ducked]",
      "[vo_main][bgm_ducked]amix=inputs=2:duration=first:normalize=0[aout]",
    ].join(";");

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      concatVoicePath,
      "-i",
      bgmTrackPath,
      "-filter_complex",
      duckFilter,
      "-map",
      "[aout]",
      "-ar",
      "48000",
      "-ac",
      "2",
      preMasterAudioPath,
    ]);
  } else {
    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      concatVoicePath,
      "-af",
      "highpass=f=85,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=120:makeup=2",
      "-ar",
      "48000",
      "-ac",
      "2",
      preMasterAudioPath,
    ]);
  }

  // 5. Two-Pass Linear Broadcast Loudness Normalization (-14 LUFS) + Lookahead Limiter
  const pass1 = await runFfmpeg(config.FFMPEG_PATH, [
    "-i",
    preMasterAudioPath,
    "-af",
    "loudnorm=I=-14:TP=-1.0:LRA=7:print_format=json",
    "-f",
    "null",
    "-",
  ]);
  const stats = parseLoudnormStats(pass1.stderr);
  const masteredAudioPath = path.join(workDir, "audio_mastered.wav");

  const loudnormPass2 = [
    `loudnorm=I=-14:TP=-1.0:LRA=7`,
    `measured_I=${stats.input_i}`,
    `measured_TP=${stats.input_tp}`,
    `measured_LRA=${stats.input_lra}`,
    `measured_thresh=${stats.input_thresh}`,
    `offset=${stats.target_offset}`,
    `linear=true`,
  ].join(":");

  await runFfmpeg(config.FFMPEG_PATH, [
    "-i",
    preMasterAudioPath,
    "-af",
    `${loudnormPass2},alimiter=limit=0.95:attack=5:release=50`,
    "-ar",
    "48000",
    "-ac",
    "2",
    masteredAudioPath,
  ]);

  // 6. Final Single-Pass Video Mastering + ASS Burn-In + Perceptual Entropy + Metadata Strip
  const entropy = generateEntropyParams();
  const fontsDir = path.resolve("assets/fonts");
  const videoFilter = buildMasterVideoChain({
    inLabel: "0:v",
    outLabel: "vfinal",
    framingMode,
    assFilePath,
    fontsDir,
    entropy,
  });

  await runFfmpeg(config.FFMPEG_PATH, [
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    videoListPath,
    "-i",
    masteredAudioPath,
    "-filter_complex",
    videoFilter,
    "-map",
    "[vfinal]",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-level",
    "4.2",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-maxrate",
    "12M",
    "-bufsize",
    "24M",
    "-g",
    "60",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    "-map_metadata",
    "-1",
    "-fflags",
    "+bitexact",
    "-movflags",
    "+faststart",
    outputVideoPath,
  ]);

  return {
    outputVideoPath,
    assFilePath,
    bgmTrack: bgmTrackPath ? path.basename(bgmTrackPath) : null,
    totalDurationTargetSec,
  };
}

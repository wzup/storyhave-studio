import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { generateAssSubtitles } from "../ffmpeg/assGenerator.js";
import { renderCoverImage } from "../ffmpeg/coverGenerator.js";
import {
  buildMasterVideoChain,
  generateEntropyParams,
  parseLoudnormStats,
} from "../ffmpeg/filters.js";
import { runFfmpeg } from "../ffmpeg/runner.js";
import { buildSoundDesignBed } from "../ffmpeg/sfxGenerator.js";
import type {
  AnalysisResult,
  FramingMode,
  IngestResult,
  RenderedSegment,
  SynthesizedStep,
  WordTimestamp,
} from "../schemas/pipeline.js";
import { shortHash } from "../utils/hash.js";

export interface MasterRenderOptions {
  experimentId: string;
  ingest: IngestResult;
  analysis: AnalysisResult;
  synthesizedSteps: SynthesizedStep[];
  segments: RenderedSegment[];
  framingMode: FramingMode;
  config: AppConfig;
  outputVideoPath: string;
  bgmPath?: string | null;
  skipCover?: boolean;
}

export interface MasterRenderOutput {
  outputVideoPath: string;
  coverImagePath: string | null;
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
  const language = analysis.language ?? "en";
  const assContent = generateAssSubtitles({
    words: globalWords,
    hookBannerText: analysis.hook_banner_text,
    hookBannerDurationSec: Math.min(2.2, totalDurationTargetSec * 0.15),
    language,
    wordsPerPhrase: 3,
  });
  const assFilePath = path.join(workDir, `${shortHash(assContent)}.ass`);
  await writeFile(assFilePath, assContent, "utf8");

  // 2b. Render custom high-CTR 1080x1920 cover.png (unless skipped or cover explicitly null)
  let coverImagePath: string | null = null;
  if (!options.skipCover && analysis.cover !== null) {
    const coverSpec = analysis.cover ?? {
      headline: analysis.hook_banner_text,
      highlight: "storyhave_bot",
      cta_badge: "Telegram: storyhave_bot",
      src_frame_time: analysis.cold_open
        ? analysis.cold_open.src_start + 0.5
        : options.ingest.cfrProbe.durationSec * 0.94,
    };
    const coverOutPath = path.join(path.dirname(outputVideoPath), "cover.png");
    coverImagePath = await renderCoverImage({
      ffmpegPath: config.FFMPEG_PATH,
      cfrVideoPath: options.ingest.cfrVideoPath,
      videoDurationSec: options.ingest.cfrProbe.durationSec,
      language,
      cover: coverSpec,
      outputPath: coverOutPath,
      workDir,
    }).catch((err) => {
      console.warn(`  ⚠ Cover generation skipped: ${err instanceof Error ? err.message : err}`);
      return null;
    });
  }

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

  // 4. Audio Pre-Bus (highpass + voice compressor + optional time-mapped SFX/original bed + optional BGM ducking)
  const bgmTrackPath = await discoverBgmTrack(options.bgmPath);
  const step1Frames = segments[0]?.plan.targetFrames ?? 0;
  const coldOpenCutSec =
    analysis.cold_open && step1Frames > 36
      ? Math.min(step1Frames - 18, Math.max(24, Math.round((analysis.cold_open.duration_sec ?? 1.6) * 30))) /
        30
      : null;

  const soundBedPath =
    (analysis.sound_cues && analysis.sound_cues.length > 0) || coldOpenCutSec
      ? await buildSoundDesignBed({
          ffmpegPath: config.FFMPEG_PATH,
          rawAudioPath: options.ingest.rawAudioPath ?? null,
          cues: analysis.sound_cues ?? [],
          plan: segments.map((s) => s.plan),
          totalDurationSec: totalDurationTargetSec,
          workDir,
          coldOpenCutSec,
        })
      : null;

  const preMasterAudioPath = path.join(workDir, "audio_premaster.wav");

  if (soundBedPath && bgmTrackPath) {
    const mixFilter = [
      "[0:a]highpass=f=85,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=120:makeup=2,asplit=3[vo_main][vo_sc1][vo_sc2]",
      "[1:a][vo_sc1]sidechaincompress=threshold=0.04:ratio=2.5:attack=20:release=180[sfx_ducked]",
      "[2:a]volume=0.14,aloop=loop=-1:size=2e+09,atrim=0:" +
        totalDurationTargetSec.toFixed(4) +
        ",asetpts=PTS-STARTPTS[bgm_loop]",
      "[bgm_loop][vo_sc2]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=250[bgm_ducked]",
      "[vo_main][sfx_ducked][bgm_ducked]amix=inputs=3:duration=first:normalize=0[aout]",
    ].join(";");

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      concatVoicePath,
      "-i",
      soundBedPath,
      "-i",
      bgmTrackPath,
      "-filter_complex",
      mixFilter,
      "-map",
      "[aout]",
      "-ar",
      "48000",
      "-ac",
      "2",
      preMasterAudioPath,
    ]);
  } else if (soundBedPath) {
    // Voiceover front-and-center; authentic UI clicks/pop-ups, soft typing, copy pop & story music gently ducked underneath
    const sfxMixFilter = [
      "[0:a]highpass=f=85,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=120:makeup=2,asplit=2[vo_main][vo_sc]",
      "[1:a][vo_sc]sidechaincompress=threshold=0.04:ratio=2.6:attack=18:release=180[sfx_ducked]",
      "[vo_main][sfx_ducked]amix=inputs=2:duration=first:normalize=0[aout]",
    ].join(";");

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      concatVoicePath,
      "-i",
      soundBedPath,
      "-filter_complex",
      sfxMixFilter,
      "-map",
      "[aout]",
      "-ar",
      "48000",
      "-ac",
      "2",
      preMasterAudioPath,
    ]);
  } else if (bgmTrackPath) {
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
    coverImagePath,
    assFilePath,
    bgmTrack: bgmTrackPath ? path.basename(bgmTrackPath) : null,
    totalDurationTargetSec,
  };
}

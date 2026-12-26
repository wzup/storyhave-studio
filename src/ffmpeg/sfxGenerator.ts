import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ElasticPlanStep, SoundCue } from "../schemas/pipeline.js";
import { runFfmpeg } from "./runner.js";
import { deduplicateAudioEvents, mapSourceTimeToOutputTime } from "./timeMap.js";

const SAMPLE_RATE = 48_000;

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Encodes a mono float32 sample array [-1, 1] into a standard 48kHz stereo 16-bit PCM WAV Buffer.
 */
function encodeStereoWav(monoSamples: Float32Array, sampleRate = SAMPLE_RATE): Buffer {
  const numFrames = monoSamples.length;
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataSize = numFrames * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const s = Math.max(-1, Math.min(1, monoSamples[i]!));
    const int16 = Math.round(s * 32767);
    buf.writeInt16LE(int16, offset);
    buf.writeInt16LE(int16, offset + 2);
    offset += 4;
  }
  return buf;
}

/**
 * Generates a warm, pleasant iOS-style soft tactile keyboard tap (~35ms)
 * (band-limited woody thock + gentle keycap transient, zero harsh digital buzz).
 */
function synthesizeSoftKeyTap(pitchJitter = 1.0, velocity = 0.85): Float32Array {
  const dur = 0.042;
  const n = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(n);
  let lp = 0;

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    // Soft organic woody body resonance (~620Hz dropping to ~280Hz)
    const bodyFreq = (280 + 340 * Math.exp(-t * 140)) * pitchJitter;
    const body = Math.sin(2 * Math.PI * bodyFreq * t) * Math.exp(-t * 95) * 0.55;
    // Subtle high-mid tactile click (~2.1kHz)
    const click = Math.sin(2 * Math.PI * 2100 * pitchJitter * t) * Math.exp(-t * 280) * 0.25;
    // Tiny filtered micro-noise transient for physical realism
    const rawNoise = (Math.sin(i * 12.9898) * 43758.5453) % 1;
    lp = lp * 0.72 + rawNoise * 0.28;
    const transient = lp * Math.exp(-t * 320) * 0.22;

    const attack = Math.min(1, t / 0.0018);
    out[i] = (body + click + transient) * attack * velocity;
  }
  return out;
}

/**
 * Generates a clean, modern iOS-like crystalline two-note "Copy URL" confirmation pop (~190ms):
 * soft warm marimba/glass pop (A5 880Hz -> E6 1318.5Hz) that sounds natural and unobtrusive.
 */
function synthesizeCopyPop(): Float32Array {
  const dur = 0.22;
  const n = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    let v = 0;

    // Note 1: warm subtle pop at t=0.00s (880 Hz + soft octave overtone)
    const a1 = Math.min(1, t / 0.004) * Math.exp(-t * 28);
    v += (Math.sin(2 * Math.PI * 880 * t) * 0.55 + Math.sin(2 * Math.PI * 1760 * t) * 0.12) * a1;

    // Note 2: pleasant upward confirmation shimmer at t=0.055s (1318.5 Hz)
    if (t >= 0.055) {
      const t2 = t - 0.055;
      const a2 = Math.min(1, t2 / 0.005) * Math.exp(-t2 * 20);
      v +=
        (Math.sin(2 * Math.PI * 1318.5 * t2) * 0.62 +
          Math.sin(2 * Math.PI * 2637 * t2) * 0.1) *
        a2;
    }

    out[i] = v * 0.75;
  }
  return out;
}

/**
 * Generates a natural rhythmic burst of soft phone typing taps lasting `durationSec`.
 */
async function renderTypingBurstWav(
  outPath: string,
  durationSec: number,
  clicksPerSec: number
): Promise<void> {
  const totalSamples = Math.max(1, Math.ceil((durationSec + 0.1) * SAMPLE_RATE));
  const mix = new Float32Array(totalSamples);
  const avgStep = 1 / clicksPerSec;

  // Deterministic pseudo-random human typing cadence (micro-timing & velocity variance)
  let t = 0.04;
  let idx = 0;
  while (t < durationSec - 0.05) {
    const jitter = Math.sin(idx * 2.7 + 0.5) * 0.025;
    const pitch = 0.92 + ((idx * 37) % 17) * 0.01;
    const vel = 0.68 + ((idx * 29) % 10) * 0.03;
    const tap = synthesizeSoftKeyTap(pitch, vel);
    const startIdx = Math.max(0, Math.floor((t + jitter) * SAMPLE_RATE));

    for (let j = 0; j < tap.length && startIdx + j < mix.length; j++) {
      mix[startIdx + j] = (mix[startIdx + j] ?? 0) + tap[j]!;
    }
    t += avgStep * (0.85 + ((idx * 19) % 7) * 0.05);
    idx++;
  }

  await writeFile(outPath, encodeStereoWav(mix));
}

/**
 * Generates a smooth, airy transition whoosh (~240ms) for the Result-First Cold Open cut.
 */
function synthesizeWhoosh(): Float32Array {
  const dur = 0.24;
  const n = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(n);
  let lp1 = 0;
  let lp2 = 0;

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const progress = t / dur;
    const env = Math.sin(Math.PI * progress) ** 1.6;
    const raw = (Math.sin(i * 19.317 + i * i * 0.00013) * 43758.5453) % 1;
    // Sweep low-pass cutoff upward then downward for a clean airy swoosh
    const alpha = 0.04 + 0.24 * Math.sin(Math.PI * progress);
    lp1 += alpha * (raw - lp1);
    lp2 += alpha * (lp1 - lp2);
    const body = Math.sin(2 * Math.PI * (140 + 260 * progress) * t) * 0.14;
    out[i] = (lp2 * 0.9 + body) * env * 0.65;
  }
  return out;
}

export async function ensureSfxAssets(sfxDir = path.resolve("assets/sfx")): Promise<{
  copyPopPath: string;
  whooshPath: string;
}> {
  await mkdir(sfxDir, { recursive: true });
  const copyPopPath = path.join(sfxDir, "copy_pop.wav");
  const whooshPath = path.join(sfxDir, "whoosh.wav");
  if (!(await fileExists(copyPopPath))) {
    await writeFile(copyPopPath, encodeStereoWav(synthesizeCopyPop()));
  }
  if (!(await fileExists(whooshPath))) {
    await writeFile(whooshPath, encodeStereoWav(synthesizeWhoosh()));
  }
  return { copyPopPath, whooshPath };
}

export interface BuildSoundBedOptions {
  ffmpegPath: string;
  rawAudioPath: string | null;
  cues: SoundCue[];
  plan: ElasticPlanStep[];
  totalDurationSec: number;
  workDir: string;
  /** Optional timestamp (in output seconds) where Result-First cold open cuts to Step 1 */
  coldOpenCutSec?: number | null;
}

/**
 * Builds a single frame-accurate 48kHz stereo background SFX + original audio bed:
 * - Original UI clicks/pop-ups extracted at 1.0x natural pitch (no chipmunk distortion!)
 * - Rapid pop-ups deduplicated so they never overlap after video speed-ups
 * - Original IG story music extracted at 1.0x natural pitch with smooth fades
 * - Subtle synthesized typing burst & copy-URL chime mapped to exact output cues
 */
export async function buildSoundDesignBed(
  options: BuildSoundBedOptions
): Promise<string | null> {
  const { ffmpegPath, rawAudioPath, cues, plan, totalDurationSec, workDir, coldOpenCutSec } =
    options;
  if (cues.length === 0 && !coldOpenCutSec) return null;

  const sfxWorkDir = path.join(workDir, "sfx_clips");
  await mkdir(sfxWorkDir, { recursive: true });
  const { copyPopPath, whooshPath } = await ensureSfxAssets();

  interface PreparedClip {
    filePath: string;
    outTimeSec: number;
    gainDb: number;
  }

  const rawOneShotCandidates: Array<{
    outTimeSec: number;
    group?: string;
    minSpacingSec?: number;
    payload: Extract<SoundCue, { kind: "raw_oneshot" }>;
  }> = [];

  const prepared: PreparedClip[] = [];
  let clipIndex = 0;

  if (coldOpenCutSec && coldOpenCutSec > 0.25 && coldOpenCutSec < totalDurationSec - 0.3) {
    prepared.push({
      filePath: whooshPath,
      outTimeSec: Math.max(0, coldOpenCutSec - 0.12),
      gainDb: -15,
    });
  }

  for (const cue of cues) {
    if (cue.kind === "raw_oneshot") {
      if (!rawAudioPath) continue;
      const outTime = mapSourceTimeToOutputTime(cue.src_time, plan);
      if (outTime === null || outTime >= totalDurationSec - 0.1) continue;
      rawOneShotCandidates.push({
        outTimeSec: outTime,
        group: cue.group,
        minSpacingSec: cue.min_spacing_sec,
        payload: cue,
      });
    } else if (cue.kind === "raw_bed") {
      if (!rawAudioPath) continue;
      const outStart = mapSourceTimeToOutputTime(cue.src_start, plan);
      const outEnd = mapSourceTimeToOutputTime(cue.src_end, plan) ?? totalDurationSec;
      if (outStart === null) continue;

      const availableOutDur = Math.max(0.25, Math.min(totalDurationSec - outStart, outEnd - outStart));
      const srcClipDur = Math.min(cue.src_end - cue.src_start, availableOutDur);
      if (srcClipDur < 0.2) continue;

      const fadeIn = Math.min(cue.fade_in ?? 0.25, srcClipDur * 0.3);
      const fadeOut = Math.min(cue.fade_out ?? 0.35, srcClipDur * 0.35);
      const fadeOutStart = Math.max(0, srcClipDur - fadeOut);

      const outClip = path.join(sfxWorkDir, `bed_${clipIndex++}.wav`);
      await runFfmpeg(ffmpegPath, [
        "-i",
        rawAudioPath,
        "-af",
        `atrim=start=${cue.src_start.toFixed(4)}:duration=${srcClipDur.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`,
        "-ar",
        "48000",
        "-ac",
        "2",
        outClip,
      ]);

      prepared.push({
        filePath: outClip,
        outTimeSec: outStart,
        gainDb: cue.gain_db ?? -16,
      });
    } else if (cue.kind === "sfx_typing") {
      const outStart = mapSourceTimeToOutputTime(cue.src_start, plan);
      const outEnd = mapSourceTimeToOutputTime(cue.src_end, plan);
      if (outStart === null || outEnd === null || outEnd - outStart < 0.25) continue;

      const burstPath = path.join(sfxWorkDir, `typing_${clipIndex++}.wav`);
      await renderTypingBurstWav(burstPath, outEnd - outStart, cue.clicks_per_sec ?? 5.2);
      prepared.push({
        filePath: burstPath,
        outTimeSec: outStart,
        gainDb: cue.gain_db ?? -18,
      });
    } else if (cue.kind === "sfx_oneshot") {
      const outTime = mapSourceTimeToOutputTime(cue.src_time, plan);
      if (outTime === null || outTime >= totalDurationSec - 0.08) continue;
      prepared.push({
        filePath: copyPopPath,
        outTimeSec: outTime,
        gainDb: cue.gain_db ?? -14,
      });
    }
  }

  // Anti-overlap deduplication on raw_oneshot cues (e.g., rapid Telegram story pop-ups)
  const dedupedRawShots = deduplicateAudioEvents(rawOneShotCandidates, 0.55);
  for (const item of dedupedRawShots) {
    if (!rawAudioPath) continue;
    const cue = item.payload;
    const clipDur = Math.min(cue.clip_duration ?? 0.45, Math.max(0.12, totalDurationSec - item.outTimeSec));
    const fadeOut = Math.min(0.08, clipDur * 0.25);
    const fadeOutStart = Math.max(0, clipDur - fadeOut);
    const shotPath = path.join(sfxWorkDir, `raw_shot_${clipIndex++}.wav`);

    await runFfmpeg(ffmpegPath, [
      "-i",
      rawAudioPath,
      "-af",
      `atrim=start=${Math.max(0, cue.src_time - 0.02).toFixed(4)}:duration=${clipDur.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`,
      "-ar",
      "48000",
      "-ac",
      "2",
      shotPath,
    ]);

    prepared.push({
      filePath: shotPath,
      outTimeSec: item.outTimeSec,
      gainDb: cue.gain_db ?? -14,
    });
  }

  if (prepared.length === 0) return null;

  // Mix all timed clips onto a silent 48kHz stereo timeline canvas matching exact reel length
  const ffmpegInputs: string[] = [
    "-f",
    "lavfi",
    "-t",
    totalDurationSec.toFixed(6),
    "-i",
    "anullsrc=r=48000:cl=stereo",
  ];

  const filterChains: string[] = [];
  const mixInputs: string[] = ["[0:a]"];

  for (let i = 0; i < prepared.length; i++) {
    const clip = prepared[i]!;
    ffmpegInputs.push("-i", clip.filePath);
    const inputIdx = i + 1;
    const delayMs = Math.max(0, Math.round(clip.outTimeSec * 1000));
    filterChains.push(
      `[${inputIdx}:a]volume=${clip.gainDb}dB,adelay=${delayMs}|${delayMs}[c${i}]`
    );
    mixInputs.push(`[c${i}]`);
  }

  filterChains.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:normalize=0,atrim=0:${totalDurationSec.toFixed(6)},asetpts=PTS-STARTPTS[bed]`
  );

  const bedPath = path.join(workDir, "sound_design_bed.wav");
  await runFfmpeg(ffmpegPath, [
    ...ffmpegInputs,
    "-filter_complex",
    filterChains.join(";"),
    "-map",
    "[bed]",
    "-ar",
    "48000",
    "-ac",
    "2",
    bedPath,
  ]);

  return bedPath;
}

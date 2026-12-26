import { z } from "zod";

export const FramingModeSchema = z.enum(["framed", "smart-crop", "active-roi-zoom"]);
export type FramingMode = z.infer<typeof FramingModeSchema>;

export const LanguageCodeSchema = z.enum(["en", "es", "ar", "pt"]);
export type LanguageCode = z.infer<typeof LanguageCodeSchema>;

export const VideoProbeSchema = z.object({
  path: z.string(),
  durationSec: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  rFrameRate: z.number().positive(),
  avgFrameRate: z.number().positive(),
  isVfr: z.boolean(),
  pixFmt: z.string(),
  colorTransfer: z.string().optional(),
  colorRange: z.string().optional(),
  isHdr: z.boolean(),
  isFullColorRange: z.boolean(),
  hasAudio: z.boolean(),
  fileSizeBytes: z.number().nonnegative(),
});
export type VideoProbe = z.infer<typeof VideoProbeSchema>;

export const IngestResultSchema = z.object({
  inputHash: z.string(),
  rawProbe: VideoProbeSchema,
  cfrVideoPath: z.string(),
  geminiProxyPath: z.string(),
  rawAudioPath: z.string().nullable().optional(),
  cfrProbe: VideoProbeSchema,
  cached: z.boolean(),
});
export type IngestResult = z.infer<typeof IngestResultSchema>;

/**
 * Optional normalized Region-of-Interest bounding box [0..1] for future
 * active-zone smart zoom-in / zoom-out transitions.
 */
export const FocusBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().gt(0).max(1),
  h: z.number().gt(0).max(1),
});
export type FocusBox = z.infer<typeof FocusBoxSchema>;

export const StepItemSchema = z.object({
  step: z.number().int().positive(),
  action: z.string().min(1),
  vid_start: z.number().nonnegative(),
  vid_end: z.number().positive(),
  vo_line: z.string().min(1),
  idle_middle_start: z.number().nonnegative().nullable().optional(),
  idle_middle_end: z.number().nonnegative().nullable().optional(),
  focus_box: FocusBoxSchema.nullable().optional(),
});
export type StepItem = z.infer<typeof StepItemSchema>;

export const PrivacyBlurSchema = z.object({
  src_start: z.number().nonnegative(),
  src_end: z.number().positive(),
  /** Normalized [0..1] rectangle in source video coordinates */
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().gt(0).max(1),
  h: z.number().gt(0).max(1),
  radius: z.number().int().min(4).max(60).optional().default(28),
});
export type PrivacyBlur = z.infer<typeof PrivacyBlurSchema>;

export const SoundCueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("raw_oneshot"),
    label: z.string().optional(),
    src_time: z.number().nonnegative(),
    clip_duration: z.number().positive().max(3).optional().default(0.45),
    gain_db: z.number().min(-40).max(6).optional().default(-14),
    /** Deduplication group (e.g. "story_pop") enforcing non-overlapping minimum spacing */
    group: z.string().optional(),
    min_spacing_sec: z.number().positive().optional().default(0.55),
  }),
  z.object({
    kind: z.literal("raw_bed"),
    label: z.string().optional(),
    src_start: z.number().nonnegative(),
    src_end: z.number().positive(),
    gain_db: z.number().min(-40).max(6).optional().default(-16),
    fade_in: z.number().nonnegative().optional().default(0.25),
    fade_out: z.number().nonnegative().optional().default(0.35),
  }),
  z.object({
    kind: z.literal("sfx_typing"),
    label: z.string().optional(),
    src_start: z.number().nonnegative(),
    src_end: z.number().positive(),
    gain_db: z.number().min(-40).max(6).optional().default(-18),
    clicks_per_sec: z.number().positive().max(15).optional().default(5.2),
  }),
  z.object({
    kind: z.literal("sfx_oneshot"),
    label: z.string().optional(),
    sfx: z.enum(["copy_pop"]),
    src_time: z.number().nonnegative(),
    gain_db: z.number().min(-40).max(6).optional().default(-14),
  }),
]);
export type SoundCue = z.infer<typeof SoundCueSchema>;

export const ColdOpenSchema = z.object({
  src_start: z.number().nonnegative(),
  src_end: z.number().positive(),
  /** Target visual duration of the opening payoff flash inside Step 1 (default 1.6s) */
  duration_sec: z.number().min(0.8).max(2.5).optional().default(1.6),
});
export type ColdOpen = z.infer<typeof ColdOpenSchema>;

export const CoverSpecSchema = z.object({
  headline: z.string().min(3).max(55),
  highlight: z.string().min(3).max(55),
  cta_badge: z.string().min(3).max(55).optional().default("Telegram: storyhave_bot"),
  src_frame_time: z.number().nonnegative().optional(),
});
export type CoverSpec = z.infer<typeof CoverSpecSchema>;

export const AnalysisResultSchema = z.object({
  language: LanguageCodeSchema.optional(),
  steps: z.array(StepItemSchema).min(1).max(15),
  hook_banner_text: z.string().min(3).max(90),
  tiktok_caption: z.string().min(5).max(500),
  hashtags: z.array(z.string().min(2)).min(3).max(12),
  pinned_comment: z.string().min(5).max(350),
  cold_open: ColdOpenSchema.nullable().optional(),
  cover: CoverSpecSchema.nullable().optional(),
  privacy_blurs: z.array(PrivacyBlurSchema).optional(),
  sound_cues: z.array(SoundCueSchema).optional(),
});
export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;

/**
 * JSON Schema passed directly to Gemini Interactions API `response_format.schema`.
 */
export const ANALYSIS_JSON_SCHEMA = {
  type: "object",
  properties: {
    steps: {
      type: "array",
      description: "Ordered sequential tutorial steps covering the screen recording.",
      items: {
        type: "object",
        properties: {
          step: { type: "integer", description: "1-based step index." },
          action: { type: "string", description: "Concise description of what happens on screen." },
          vid_start: {
            type: "number",
            description: "Exact start time in seconds matching the burned-in top-corner clock.",
          },
          vid_end: {
            type: "number",
            description: "Exact end time in seconds matching the burned-in top-corner clock.",
          },
          vo_line: {
            type: "string",
            description: "Punchy, natural TikTok UGC voiceover line for this step (5-14 words).",
          },
          idle_middle_start: {
            type: ["number", "null"],
            description:
              "Optional start time (seconds) of idle typing/loading dead-air inside [vid_start, vid_end].",
          },
          idle_middle_end: {
            type: ["number", "null"],
            description:
              "Optional end time (seconds) of idle typing/loading dead-air inside [vid_start, vid_end].",
          },
          focus_box: {
            type: ["object", "null"],
            description:
              "Optional normalized [0..1] bounding box of the primary interactive UI element in this step.",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              w: { type: "number" },
              h: { type: "number" },
            },
            required: ["x", "y", "w", "h"],
          },
        },
        required: ["step", "action", "vid_start", "vid_end", "vo_line"],
      },
    },
    hook_banner_text: {
      type: "string",
      description:
        "Ultra-short 3-6 word scroll-stopper banner displayed during the first 2.2 seconds.",
    },
    tiktok_caption: {
      type: "string",
      description:
        "TikTok caption with single CTA to search storyhave_bot in Telegram. No https:// URLs, no 'link in bio', no banned surveillance words.",
    },
    hashtags: {
      type: "array",
      items: { type: "string" },
      description: "4-7 relevant hashtags starting with #.",
    },
    pinned_comment: {
      type: "string",
      description:
        "Pinned comment reinforcing the single CTA: search storyhave_bot in Telegram.",
    },
  },
  required: ["steps", "hook_banner_text", "tiktok_caption", "hashtags", "pinned_comment"],
} as const;

export const WordTimestampSchema = z.object({
  word: z.string().min(1),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
});
export type WordTimestamp = z.infer<typeof WordTimestampSchema>;

export const SynthesizedStepSchema = z.object({
  step: z.number().int().positive(),
  audioPath: z.string(),
  durationSec: z.number().positive(),
  words: z.array(WordTimestampSchema),
  ttsText: z.string(),
  displayText: z.string(),
  cached: z.boolean(),
  charsBilled: z.number().int().nonnegative(),
  alignmentSource: z.enum(["native", "gemini-transcribe-1", "synthetic"]),
});
export type SynthesizedStep = z.infer<typeof SynthesizedStepSchema>;

export const WarpZoneSchema = z.object({
  label: z.enum(["full", "lead", "middle", "tail"]),
  srcStart: z.number().nonnegative(),
  srcEnd: z.number().positive(),
  speed: z.number().positive(),
});
export type WarpZone = z.infer<typeof WarpZoneSchema>;

export const ElasticPlanStepSchema = z.object({
  step: z.number().int().positive(),
  mode: z.enum(["normal", "heavy_compress", "freeze_pad"]),
  vidStart: z.number().nonnegative(),
  vidEnd: z.number().positive(),
  rawVideoDurationSec: z.number().positive(),
  audioDurationSec: z.number().positive(),
  targetFrames: z.number().int().positive(),
  targetDurationSec: z.number().positive(),
  cumulativeStartSec: z.number().nonnegative(),
  speedRatio: z.number().positive(),
  freezePadDurationSec: z.number().nonnegative(),
  zones: z.array(WarpZoneSchema).min(1),
  warnings: z.array(z.string()),
});
export type ElasticPlanStep = z.infer<typeof ElasticPlanStepSchema>;

export const RenderedSegmentSchema = z.object({
  step: z.number().int().positive(),
  videoPath: z.string(),
  audioPath: z.string(),
  plan: ElasticPlanStepSchema,
  cached: z.boolean(),
});
export type RenderedSegment = z.infer<typeof RenderedSegmentSchema>;

export const QaReportSchema = z.object({
  passed: z.boolean(),
  failures: z.array(z.string()),
  warnings: z.array(z.string()),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  fps: z.number().nonnegative(),
  pixFmt: z.string(),
  durationSec: z.number().nonnegative(),
  fileSizeBytes: z.number().nonnegative(),
  meanVolumeDb: z.number().nullable(),
  maxVolumeDb: z.number().nullable(),
  maxBlackDurationSec: z.number().nonnegative(),
  maxFreezeDurationSec: z.number().nonnegative(),
  contactSheetPath: z.string().nullable(),
});
export type QaReport = z.infer<typeof QaReportSchema>;

export const CostBreakdownSchema = z.object({
  geminiUsd: z.number().nonnegative(),
  ttsUsd: z.number().nonnegative(),
  alignmentUsd: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  geminiInputTokens: z.number().int().nonnegative(),
  geminiOutputTokens: z.number().int().nonnegative(),
  ttsCharacters: z.number().int().nonnegative(),
});
export type CostBreakdown = z.infer<typeof CostBreakdownSchema>;

export const ExperimentRecordSchema = z.object({
  experimentId: z.string(),
  createdAt: z.string(),
  inputFile: z.string(),
  inputHash: z.string(),
  outputVideoPath: z.string(),
  copyTextPath: z.string(),
  contactSheetPath: z.string().nullable(),
  coverImagePath: z.string().nullable().optional(),
  language: LanguageCodeSchema.optional(),
  hookBannerText: z.string(),
  ctaTarget: z.string(),
  geminiModel: z.string(),
  ttsProvider: z.string(),
  framingMode: FramingModeSchema,
  bgmTrack: z.string().nullable(),
  rawDurationSec: z.number().positive(),
  finalDurationSec: z.number().positive(),
  compressionRatio: z.number().positive(),
  qa: QaReportSchema,
  cost: CostBreakdownSchema,
  telegramDelivered: z.boolean(),
  manualPerformance: z.object({
    tiktokUrl: z.string().nullable(),
    views24h: z.number().int().nullable(),
    avgWatchSec: z.number().nullable(),
    completionRatePct: z.number().nullable(),
    botStarts24h: z.number().int().nullable(),
  }),
});
export type ExperimentRecord = z.infer<typeof ExperimentRecordSchema>;

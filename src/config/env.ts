import "dotenv/config";
import { z } from "zod";
import { FramingModeSchema } from "../schemas/pipeline.js";

const EnvSchema = z.object({
  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().min(1).default("gemini-4-hydrogen"),
  GEMINI_FALLBACK_MODEL: z.string().optional().default("gemini-3.5-flash-lite"),
  GEMINI_VIDEO_FPS: z.coerce.number().gt(0).lte(24).default(2),
  GEMINI_VIDEO_RESOLUTION: z.enum(["low", "medium", "high"]).default("medium"),

  TTS_PROVIDER: z.enum(["elevenlabs", "fish"]).default("elevenlabs"),
  ELEVENLABS_API_KEY: z.string().optional().default(""),
  ELEVENLABS_VOICE_ID: z.string().optional().default(""),
  ELEVENLABS_MODEL_ID: z.string().min(1).default("eleven_turbo_v2_5"),

  FISH_AUDIO_API_KEY: z.string().optional().default(""),
  FISH_AUDIO_REFERENCE_ID: z.string().optional().default(""),

  VIDEO_FRAMING_MODE: FramingModeSchema.default("framed"),
  FFMPEG_PATH: z.string().min(1).default("ffmpeg"),
  FFPROBE_PATH: z.string().min(1).default("ffprobe"),

  TELEGRAM_BOT_TOKEN: z.string().optional().default(""),
  TELEGRAM_CHAT_ID: z.string().optional().default(""),

  MAX_COST_PER_REEL_USD: z.coerce.number().positive().default(0.15),

  AVATAR_WORKER_URL: z.string().optional().default(""),
  AVATAR_WORKER_API_KEY: z.string().optional().default(""),
});

export type AppConfig = z.infer<typeof EnvSchema>;

let cachedConfig: AppConfig | null = null;

export function loadConfig(): AppConfig {
  if (cachedConfig) return cachedConfig;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  cachedConfig = parsed.data;
  return cachedConfig;
}

export function requireEnvKey(value: string, keyName: string, purpose: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("your_")) {
    throw new Error(
      `Missing required environment variable ${keyName} (needed for ${purpose}). Set it in .env.`
    );
  }
  return trimmed;
}

import { requireEnvKey, type AppConfig } from "../../config/env.js";
import type { LanguageCode } from "../../schemas/pipeline.js";
import { ElevenLabsTTSProvider } from "./elevenlabs.js";
import { FishAudioTTSProvider } from "./fishAudio.js";
import type { TTSProvider } from "./types.js";

export function createTtsProvider(config: AppConfig, language: LanguageCode = "en"): TTSProvider {
  if (config.TTS_PROVIDER === "elevenlabs") {
    const apiKey = requireEnvKey(
      config.ELEVENLABS_API_KEY,
      "ELEVENLABS_API_KEY",
      "Stage 2 ElevenLabs voice synthesis"
    );
    const voiceId = requireEnvKey(
      config.ELEVENLABS_VOICE_ID,
      "ELEVENLABS_VOICE_ID",
      "Stage 2 ElevenLabs voice selection"
    );
    // Automatically use eleven_multilingual_v2 for Spanish, Arabic, and Portuguese
    const modelId = language === "en" ? config.ELEVENLABS_MODEL_ID : "eleven_multilingual_v2";
    return new ElevenLabsTTSProvider(apiKey, voiceId, modelId);
  }

  const fishKey = requireEnvKey(
    config.FISH_AUDIO_API_KEY,
    "FISH_AUDIO_API_KEY",
    "Stage 2 Fish Audio voice synthesis"
  );
  return new FishAudioTTSProvider(fishKey, config.FISH_AUDIO_REFERENCE_ID || undefined);
}

export function createFishFallbackProvider(config: AppConfig): FishAudioTTSProvider | null {
  const key = config.FISH_AUDIO_API_KEY.trim();
  if (!key || key.startsWith("your_")) return null;
  return new FishAudioTTSProvider(key, config.FISH_AUDIO_REFERENCE_ID || undefined);
}

export function isTtsQuotaOrPaymentError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\b(401|402|429)\b/.test(msg) ||
    /quota_exceeded|exceeds your quota|insufficient|credit|payment_required|paid_plan|subscription|free_tier/i.test(
      msg
    )
  );
}

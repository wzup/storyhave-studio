import { requireEnvKey, type AppConfig } from "../../config/env.js";
import { ElevenLabsTTSProvider } from "./elevenlabs.js";
import { FishAudioTTSProvider } from "./fishAudio.js";
import type { TTSProvider } from "./types.js";

export function createTtsProvider(config: AppConfig): TTSProvider {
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
    return new ElevenLabsTTSProvider(apiKey, voiceId, config.ELEVENLABS_MODEL_ID);
  }

  const fishKey = requireEnvKey(
    config.FISH_AUDIO_API_KEY,
    "FISH_AUDIO_API_KEY",
    "Stage 2 Fish Audio voice synthesis"
  );
  return new FishAudioTTSProvider(fishKey, config.FISH_AUDIO_REFERENCE_ID || undefined);
}

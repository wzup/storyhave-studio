import type { TTSProvider, TtsSynthesizeRequest, TtsSynthesizeResult } from "./types.js";

/**
 * Ultra-low-cost expressive TTS adapter for Fish Audio API (/v1/tts).
 * Because Fish Audio returns raw audio without native word timestamps,
 * Stage 2 automatically invokes GeminiTranscribeAligner to obtain exact
 * word-level timestamps for TikTok ASS captions.
 */
export class FishAudioTTSProvider implements TTSProvider {
  readonly name = "fish";
  readonly voiceCacheKey: string;

  constructor(
    private readonly apiKey: string,
    private readonly referenceId?: string
  ) {
    this.voiceCacheKey = `fish:${referenceId ?? "default"}`;
  }

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
    const body: Record<string, unknown> = {
      text: request.ttsText,
      format: "mp3",
      mp3_bitrate: 128,
      normalize: true,
      latency: "normal",
    };

    if (this.referenceId) {
      body.reference_id = this.referenceId;
    }

    const response = await fetch("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        model: "s1",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(`Fish Audio TTS error (${response.status}): ${errBody}`);
    }

    const arrayBuf = await response.arrayBuffer();
    return {
      audioBuffer: Buffer.from(arrayBuf),
      format: "mp3",
      words: undefined, // Stage 2 falls back to AlignmentProvider (gemini-transcribe-1)
      charsBilled: request.ttsText.length,
    };
  }
}

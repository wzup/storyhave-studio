import {
  applyTokenLock,
  charactersToWordTimestamps,
  type TTSProvider,
  type TtsSynthesizeRequest,
  type TtsSynthesizeResult,
} from "./types.js";

interface ElevenLabsWithTimestampsResponse {
  audio_base64: string;
  alignment?: {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
  };
  normalized_alignment?: {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
  };
}

export class ElevenLabsTTSProvider implements TTSProvider {
  readonly name = "elevenlabs";
  readonly voiceCacheKey: string;

  constructor(
    private readonly apiKey: string,
    private readonly voiceId: string,
    private readonly modelId = "eleven_turbo_v2_5"
  ) {
    this.voiceCacheKey = `elevenlabs:${voiceId}:${modelId}`;
  }

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.voiceId)}/with-timestamps?output_format=mp3_44100_128`;

    const payload: Record<string, unknown> = {
      text: request.ttsText,
      model_id: this.modelId,
      voice_settings: {
        stability: 0.42,
        similarity_boost: 0.78,
        style: 0.35,
        use_speaker_boost: true,
      },
    };

    if (request.previousText) payload.previous_text = request.previousText;
    if (request.nextText) payload.next_text = request.nextText;
    if (request.seed !== undefined) payload.seed = request.seed;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": this.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(`ElevenLabs TTS error (${response.status}): ${errBody}`);
    }

    const data = (await response.json()) as ElevenLabsWithTimestampsResponse;
    if (!data.audio_base64) {
      throw new Error("ElevenLabs response missing audio_base64.");
    }

    const align = data.normalized_alignment ?? data.alignment;
    const rawWords = align
      ? charactersToWordTimestamps(
          align.characters,
          align.character_start_times_seconds,
          align.character_end_times_seconds
        )
      : undefined;

    return {
      audioBuffer: Buffer.from(data.audio_base64, "base64"),
      format: "mp3",
      words: rawWords ? applyTokenLock(rawWords, request.displayText) : undefined,
      charsBilled: request.ttsText.length,
    };
  }
}

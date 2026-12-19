import type { WordTimestamp } from "../../schemas/pipeline.js";

export interface AlignmentRequest {
  audioPath: string;
  mimeType: "audio/wav" | "audio/mp3" | "audio/mpeg";
  expectedDisplayText: string;
  customVocabulary?: string[];
}

export interface AlignmentProvider {
  readonly name: string;
  align(request: AlignmentRequest): Promise<WordTimestamp[]>;
}

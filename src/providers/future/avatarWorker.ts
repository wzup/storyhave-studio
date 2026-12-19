/**
 * Phase 2 Provider Contract: Remote Python GPU Avatar Lip-Sync Worker
 * (Modal L4 GPU running open-weight MuseTalk 1.5 / LatentSync 1.6).
 *
 * Scaffolded in Phase 1 so the core TypeScript orchestrator requires zero
 * refactoring when AI UGC talking-head hooks are enabled in Phase 2.
 */

export type AvatarEngine = "musetalk-1.5" | "latentsync-1.6";

export interface AvatarLipSyncRequest {
  /** Base talking-head video plate (local path or signed URL) */
  drivingFaceVideoUrl: string;
  /** Pre-synthesized 48kHz voice audio (from Stage 2 TTSProvider) */
  audioUrl: string;
  engine: AvatarEngine;
  /** Optional bounding-box / crop padding multiplier around face */
  bboxShift?: number;
  /** Desired output fps matching master pipeline clock (30) */
  targetFps: 30;
  /** Optional chroma-key / alpha matting mode for PiP overlays */
  backgroundMode?: "original" | "transparent_webm" | "greenscreen";
}

export interface AvatarJobStatus {
  jobId: string;
  status: "queued" | "cold_starting" | "processing" | "completed" | "failed";
  outputVideoUrl?: string;
  durationSec?: number;
  gpuSecondsBilled?: number;
  errorMessage?: string;
}

export interface AvatarWorkerClient {
  readonly engine: AvatarEngine;
  healthCheck(): Promise<{ ok: boolean; warm: boolean; gpuType?: string }>;
  submitLipSyncJob(request: AvatarLipSyncRequest): Promise<{ jobId: string }>;
  pollJob(jobId: string, timeoutMs?: number): Promise<AvatarJobStatus>;
}

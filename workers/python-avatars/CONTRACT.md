# HTTP Worker Contract — `python-avatars` (v1)

## Authentication

All requests from the TypeScript orchestrator include:

```http
Authorization: Bearer <AVATAR_WORKER_API_KEY>
Content-Type: application/json
```

## Endpoints

### 1. Health Check
`GET /v1/health`

Response `200 OK`:
```json
{
  "ok": true,
  "warm": true,
  "gpuType": "L4",
  "engines": ["musetalk-1.5", "latentsync-1.6"]
}
```

### 2. Submit Lip-Sync Job
`POST /v1/jobs/lipsync`

Request Body:
```json
{
  "drivingFaceVideoUrl": "https://storage.example/plates/ugc_creator_01.mp4",
  "audioUrl": "https://storage.example/tts/hook_step_1.wav",
  "engine": "musetalk-1.5",
  "targetFps": 30,
  "backgroundMode": "original"
}
```

Response `202 Accepted`:
```json
{
  "jobId": "avj_01JXYZ..."
}
```

### 3. Poll Job Status
`GET /v1/jobs/:jobId`

Response `200 OK`:
```json
{
  "jobId": "avj_01JXYZ...",
  "status": "completed",
  "outputVideoUrl": "https://storage.example/out/avj_01JXYZ.mp4",
  "durationSec": 4.2,
  "gpuSecondsBilled": 6.8
}
```

## Retry & Cold-Start Policy
- Modal cold starts may take `15–45s`; the TypeScript client polls every `2s` up to `180s` timeout and retries transient `502/503/504` responses with exponential backoff.

# Phase 2: Python GPU Avatar Workers (`workers/python-avatars`)

> **Phase 1 Status:** Placeholder only — **no Python code is deployed in Phase 1**.

## Purpose

In Phase 2, this directory will host isolated serverless Python GPU workers deployed on **Modal (NVIDIA L4 GPUs)** running open-weight, zero-censorship video-to-video lip-sync models:

- **MuseTalk 1.5** (fast real-time lip-sync for talking-head hooks)
- **LatentSync 1.6** (high-fidelity diffusion lip-sync for close-up UGC hooks)

The TypeScript Master Orchestrator communicates with these workers exclusively over the HTTP contract documented in [CONTRACT.md](./CONTRACT.md) and typed in [`src/providers/future/avatarWorker.ts`](../../src/providers/future/avatarWorker.ts).

## Pairing with B-Roll

Generated talking-head hooks will composite cleanly with:
1. Real iPhone screen recordings (`assets/input/*.MOV`)
2. Filmed physical phone-in-hand B-roll
3. Optional programmatic Playwright/Remotion demos

via the `LayoutCompositor` interface (`pip_avatar_bottom_right` / `split_screen_50_50`) without refactoring Stages 0–5 of the TypeScript orchestrator.

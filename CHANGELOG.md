# Changelog

## 1.0.0 — 2026-12-31

First release.

- Two Magpie providers in one package: `bosagent-cn` (BosAgent 国内版, `bos-agent-api.bosagent.cn`) and `bosagent-global` (BosAgent 海外版, `bos-agent-api.bosagent.ai`). Both accounts stay signed in at the same time, each in its own slot.
- Sign-in methods:
  - 从本机 BosAgent 导入 — reads `%APPDATA%\BosAgent-{cn,global}\host\bos-sdk\meta.db` once and stores the account in Magpie (BosAgent no longer needs to be installed or running).
  - 粘贴凭据 JSON — `{userId, deviceId, privateKeyPem, pcBindingId}`, for machines without BosAgent; `tools/export-creds.mjs` exports it from another install.
- Requests signed locally per `BOS-AUTH-V2` (ECDSA P-256, `ecc_p256_v2`); no private key leaves the machine.
- Chat through `/official/v1/chat/completions` (OpenAI-compatible, streaming or not, `Idempotency-Key` added automatically); models read live from `/official/v1/models`, with reasoning-effort variants.
- Usage card: points balance, streak, 5-hour / 7-day request-points windows from `/user/growth/overview`.
- Daily check-in via Magpie's `auth.checkin` hook: `POST /user/growth/checkin` once per UTC day, returning `claimed` / `done` with credits and streak.
- Tests: `npm test` (signing canonical string, ECDSA round-trip, credential shapes, plugin hooks).

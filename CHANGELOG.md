# Changelog

## 1.0.2 — 2027-01-01

- Chat fetch now signs and sends the body after stripping `reasoning_effort` / `reasoningEffort` for models the vendor lists without reasoning (`gpt-6.2-sol`): Magpie fits models.dev reasoning levels onto that model id, and the vendor answers `400 INVALID_MODEL_PARAMETER` to any `reasoning_effort`. Levels learned live from `/official/v1/models` are cached so the check follows the vendor list. Tests: 14.

## 1.0.1 — 2027-01-01

Model options re-checked against the vendor's `/official/v1/models` and the real chat endpoint; check-in hardened.

- **gpt-6.2-sol is not a reasoning model.** The vendor's model list has no `reasoning` / `supported_reasoning_efforts` for it and `reasoning_effort` answers `400 INVALID_MODEL_PARAMETER`; the plugin no longer offers reasoning levels for it (nor falls back to a hard-coded list when the vendor omits them).
- **All 8 models accept image input.** `attachment` / `capabilities.input.image` are now `true` for every model (verified with a real `image_url` request on DeepSeek-V4.1-Flash, GLM-5.3-Flash and the gpt-6 family; the vendor list has no modality field, so this lives in the static table).
- Reasoning levels stay exactly as the vendor reports: DeepSeek-V4.1-Flash `low/high/xhigh/max`, GLM-5.3-Flash `low/medium/high`, gpt-6-luna / gpt-6.2-astra / gpt-6.3-astra `low/medium/high/xhigh/max` (no `off`/`none` — `reasoning_required: true`).
- Check-in: `done` now reports today's reward (`expected_base_amount + expected_bonus_amount`), 401/403 and network failures come back as `failed` with a readable message (and `signIn: "expired"` where relevant), an ineligible rejection maps to `outcome: "ineligible"`, and a claim whose `business_date` is still yesterday's UTC day is treated as `done` (so a rollover race never records a false claim). New `tools/checkin.mjs` runs the same hook from the CLI; tests grew to 13.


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

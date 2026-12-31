// magpie-plugin-bosagent: BosAgent (国内版 / 海外版) in Magpie.
//
// Two OpenCode-style provider plugins in one package:
//   BosAgentAuthPlugin       → provider "bosagent-cn"     (bos-agent-api.bosagent.cn)
//   BosAgentGlobalAuthPlugin → provider "bosagent-global" (bos-agent-api.bosagent.ai)
//
// Each provider keeps its own accounts in magpie (plugin-auth.json), so both
// editions can be signed in at the same time, without BosAgent being installed
// or running: the credentials live in magpie's own sign-in store, and every
// request is signed locally with the account's device key (BOS-AUTH-V2).
//
// Sign-in methods:
//   1. "从本机 BosAgent 导入"  reads %APPDATA%/BosAgent-<region>/host/bos-sdk/meta.db
//      of the matching edition once, and keeps the account afterwards.
//   2. "粘贴凭据 JSON"         for machines without BosAgent: userId, deviceId,
//      privateKeyPem, pcBindingId (exported from another install).
//
// Also provides:
//   * chat:  /official/v1/chat/completions (OpenAI-compatible, stream or not)
//   * models: live from /official/v1/models
//   * checkin: POST /user/growth/checkin once per UTC day (magpie's daily hook)
//   * usage:  points balance windows from /user/growth/overview

import { createHash, randomInt, sign as signPayload } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, release as osRelease } from "node:os"
import { join } from "node:path"
import { tmpdir } from "node:os"

const NPM = "@ai-sdk/openai-compatible"

const SITES = {
  "bosagent-cn": {
    id: "bosagent-cn",
    region: "cn",
    name: "BosAgent 国内版",
    regionLabel: "国内版",
    host: "bos-agent-api.bosagent.cn",
    base: "https://bos-agent-api.bosagent.cn/official/v1",
    dataDir: "BosAgent-cn",
    language: "zh-CN",
    // Static fallback list, only used before the live /official/v1/models list
    // is read (or when it can't be). Kept in sync with the vendor (checked
    // 2027-01-01): gpt-6.2-sol has no reasoning fields in the vendor's list and
    // rejects reasoning_effort with 400, so it gets no efforts; every model
    // here accepts image input (verified through the chat endpoint).
    models: [
      { id: "DeepSeek-V4.1-Flash", context: 524287, output: 524288, vision: true, efforts: ["low", "high", "xhigh", "max"], defaultEffort: "high", multiplier: 1 },
      { id: "GLM-5.3-Flash", context: 524287, output: 524288, vision: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", multiplier: 1 },
      { id: "gpt-6-luna", context: 1058575, output: 32768, vision: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", multiplier: 1.71 },
      { id: "gpt-6.2-astra", context: 1058575, output: 32768, vision: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", multiplier: 51.23 },
      { id: "gpt-6.2-sol", context: 1058575, output: 32768, vision: true, efforts: [], multiplier: 13.71 },
      { id: "gpt-6.3-astra", context: 1058575, output: 32768, vision: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", multiplier: 51.23 },
    ],
  },
  "bosagent-global": {
    id: "bosagent-global",
    region: "global",
    name: "BosAgent 海外版",
    regionLabel: "海外版",
    host: "bos-agent-api.bosagent.ai",
    base: "https://bos-agent-api.bosagent.ai/official/v1",
    dataDir: "BosAgent-global",
    language: "en",
    models: [
      { id: "DeepSeek-V4.1-Flash", context: 524287, output: 524288, vision: true, efforts: ["low", "high", "xhigh", "max"], defaultEffort: "high", multiplier: 1 },
      { id: "GLM-5.3-Flash", context: 524287, output: 524288, vision: true, efforts: ["low", "medium", "high"], defaultEffort: "medium", multiplier: 1 },
    ],
  },
}

// Last live reasoning levels per provider+model, learned from
// /official/v1/models. Used to drop reasoning_effort for models the vendor
// lists without reasoning (gpt-6.2-sol answers 400 INVALID_MODEL_PARAMETER to
// any reasoning_effort, even when magpie's models.dev catalog fits a level
// onto that model id).
const LIVE_EFFORTS = new Map()

function effortsKnownFor(site, modelId) {
  const live = LIVE_EFFORTS.get(site.id)
  if (live && live.has(modelId)) return live.get(modelId)
  const known = site.models.find((m) => m.id === modelId)
  return known ? (known.efforts ?? []) : null
}

export function stripUnsupportedReasoning(site, bodyText) {
  if (!bodyText) return bodyText
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return bodyText
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bodyText
  const modelId = typeof parsed.model === "string" ? parsed.model : ""
  const efforts = modelId ? effortsKnownFor(site, modelId) : null
  if (efforts === null || efforts.length > 0) return bodyText
  let changed = false
  for (const key of ["reasoning_effort", "reasoningEffort"]) {
    if (key in parsed) {
      delete parsed[key]
      changed = true
    }
  }
  return changed ? JSON.stringify(parsed) : bodyText
}

// ---- BOS-AUTH-V2 request signing -------------------------------------------

function sha256Hex(text) {
  return createHash("sha256").update(text ?? "").digest("hex")
}

// normTarget is the request target as BosAgent signs it: path plus its query
// parameters sorted by name (then value), each as the original `k=v` text.
export function normTarget(target) {
  const qi = target.indexOf("?")
  if (qi < 0) return target
  const p = target.slice(0, qi)
  const q = target.slice(qi + 1)
  if (!q) return p
  const parts = q
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const i = kv.indexOf("=")
      return i < 0 ? [kv, "", kv] : [kv.slice(0, i), kv.slice(i + 1), kv]
    })
  parts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return p + "?" + parts.map((x) => x[2]).join("&")
}

const NONCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
function nonce(n = 6) {
  let s = ""
  for (let i = 0; i < n; i++) s += NONCE_ALPHABET[randomInt(NONCE_ALPHABET.length)]
  return s
}

// canonicalString builds the "BOS-AUTH-V2" string the device key signs.
export function canonicalString(creds, method, target, bodyText, ts) {
  return [
    "BOS-AUTH-V2",
    String(creds.userId),
    String(creds.deviceId),
    String(ts),
    String(method).toUpperCase(),
    normTarget(target),
    sha256Hex(bodyText ?? ""),
  ].join("\n")
}

export function signHeaders(site, creds, method, target, bodyText) {
  const ts = String(Math.floor(Date.now() / 1000))
  const canon = canonicalString(creds, method, target, bodyText, ts)
  const sig = signPayload("sha256", Buffer.from(canon, "utf8"), { key: creds.privateKeyPem, dsaEncoding: "ieee-p1363" })
  const manufacturer = creds.manufacturer || `Microsoft-x64##Windows ${osRelease()}`
  return {
    accept: "*/*",
    "x-req-id": `${Date.now()}-${randomInt(1000000000, 4294967295)}`,
    "user-agent": "Bos/0.3.19 (SDK/0.3.19,main+f336f007c779) Microsoft-x64##Windows 10.0.26100",
    language: site.language,
    "x-auth-type": "ecc_p256_v2",
    "device-id": String(creds.deviceId),
    platform: "win",
    "x-device-id": String(creds.deviceId),
    manufacturer,
    "x-user-id": String(creds.userId),
    "x-timestamp": ts,
    "x-sign": sig.toString("base64url"),
    "bos-nonce": nonce(6),
  }
}

// ---- authenticated API calls -------------------------------------------------

async function api(site, creds, method, path, body, timeoutMs = 20000) {
  const bodyText = body === undefined || body === null ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const headers = signHeaders(site, creds, method, path, bodyText)
  if (bodyText) headers["content-type"] = "application/json"
  const res = await fetch(`https://${site.host}${path}`, {
    method,
    headers,
    body: bodyText || undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}

async function overview(site, creds) {
  const r = await api(site, creds, "GET", "/user/growth/overview")
  if (r.status === 200 && r.json && r.json.code === 0) return r.json.data
  const err = new Error(`BosAgent growth overview failed (HTTP ${r.status}): ${String(r.text || "").slice(0, 200)}`)
  err.status = r.status
  throw err
}

// ---- credentials ---------------------------------------------------------------

function credsOf(auth) {
  if (!auth || typeof auth !== "object") return null
  let src = null
  if (auth.type === "api" && typeof auth.key === "string") {
    try {
      const j = JSON.parse(auth.key)
      if (j && j.userId && j.deviceId && j.privateKeyPem) src = j
    } catch {}
  } else if (auth.userId && auth.deviceId && auth.privateKeyPem) {
    src = auth
  }
  if (!src) return null
  return {
    userId: String(src.userId),
    deviceId: String(src.deviceId),
    privateKeyPem: String(src.privateKeyPem),
    pcBindingId: src.pcBindingId != null ? String(src.pcBindingId) : "",
    accountId: src.accountId || auth.accountId || src.email || src.phone || src.name || "",
    email: src.email || "",
    phone: src.phone || "",
  }
}

function normalizePasted(raw) {
  let j = raw
  if (typeof raw === "string") {
    let s = raw.trim()
    // tolerate a "privateKeyPem": "..." line with literal \n
    try {
      j = JSON.parse(s)
    } catch {
      const m = s.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)
      if (!m) return { error: "无法解析：需要 JSON（userId、deviceId、privateKeyPem、pcBindingId）" }
      return { error: "JSON 里缺少 userId 或 deviceId；只识别到私钥" }
    }
  }
  if (!j || typeof j !== "object") return { error: "凭据必须是 JSON 对象" }
  const userId = j.userId ?? j.user_id ?? j.uid ?? j.id
  const deviceId = j.deviceId ?? j.device_id
  const privateKeyPem = j.privateKeyPem ?? j.private_key ?? j.privateKey ?? j.auth_private_key
  if (!userId || !deviceId || !privateKeyPem) return { error: "缺少字段：需要 userId、deviceId、privateKeyPem、pcBindingId" }
  return {
    creds: {
      userId: String(userId),
      deviceId: String(deviceId),
      privateKeyPem: String(privateKeyPem),
      pcBindingId: j.pcBindingId != null ? String(j.pcBindingId) : j.pc_binding_id != null ? String(j.pc_binding_id) : "",
      accountId: j.accountId || j.email || j.phone || j.name || "",
      email: j.email || "",
      phone: j.phone || "",
    },
  }
}

// ---- importing the session of an installed BosAgent --------------------------

function metaDbCandidates(site) {
  const out = []
  const envKey = `BOSAGENT_SDK_DB_${site.region.toUpperCase()}`
  if (process.env[envKey]) out.push(process.env[envKey])
  if (process.env.BOSAGENT_SDK_DB && site.region === "cn") out.push(process.env.BOSAGENT_SDK_DB)
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming")
  out.push(join(appData, site.dataDir, "host", "bos-sdk", "meta.db"))
  out.push(join(homedir(), ".config", "BosAgent-" + site.region, "host", "bos-sdk", "meta.db"))
  return out
}

async function readBosAgentSession(site) {
  let Database
  try {
    ;({ Database } = await import("bun:sqlite"))
  } catch {
    return { error: "当前运行环境没有 bun:sqlite，无法读取 BosAgent 本地数据库；请改用“粘贴凭据 JSON”" }
  }
  const dbPath = metaDbCandidates(site).find((p) => existsSync(p))
  if (!dbPath) {
    return {
      error: `未找到 ${site.name} 的本地会话（${join(process.env.APPDATA || "%APPDATA%", site.dataDir, "host", "bos-sdk", "meta.db")}）。若本机没装过 BosAgent，请改用“粘贴凭据 JSON”。`,
    }
  }
  const readRows = (path) => {
    const db = new Database(path, { readonly: true })
    try {
      const rows = db.query("SELECT name, value FROM cache").all()
      const map = {}
      for (const r of rows) map[r.name] = r.value
      return map
    } finally {
      db.close()
    }
  }
  let map
  try {
    map = readRows(dbPath)
  } catch (e) {
    // WAL database busy/locked: work on a copy
    try {
      const dir = mkdtempSync(join(tmpdir(), "bosagent-meta-"))
      const copy = join(dir, "meta.db")
      copyFileSync(dbPath, copy)
      for (const suffix of ["-wal", "-shm"]) if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copy + suffix)
      map = readRows(copy)
      rmSync(dir, { recursive: true, force: true })
    } catch (e2) {
      return { error: `读取 ${dbPath} 失败：${String(e2?.message ?? e2)}` }
    }
  }
  if (!map.login || !map.auth_private_key || !map.device_id) {
    return { error: `${site.name} 的本地数据库里没有登录会话（尚未在该版本登录，或数据已清空）。` }
  }
  let login
  try {
    login = JSON.parse(map.login)
  } catch {
    return { error: "登录会话数据损坏（login 无法解析）" }
  }
  const creds = {
    userId: String(login.id ?? login.uid ?? ""),
    deviceId: String(map.device_id),
    privateKeyPem: String(map.auth_private_key),
    pcBindingId: map.pc_binding_id != null ? String(map.pc_binding_id) : "",
    email: login.email || "",
    phone: login.phone || "",
    accountId: login.email || login.phone || login.name || "",
  }
  if (!creds.userId) return { error: "登录会话缺少用户 ID" }
  return { creds, dbPath }
}

async function verifyCreds(site, creds) {
  try {
    const d = await overview(site, creds)
    const state = d?.state ?? {}
    return { ok: true, data: d }
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) return { ok: false, error: `BosAgent 拒绝了这个凭据（HTTP ${e.status}），请重新登录/导入` }
    return { ok: true, networkError: String(e?.message ?? e) }
  }
}

function successResult(site, creds, note) {
  const label = creds.accountId || creds.userId
  return {
    type: "success",
    refresh: "",
    access: "",
    expires: 0,
    source: "bosagent-device",
    keyVersion: 2,
    region: site.region,
    userId: creds.userId,
    deviceId: creds.deviceId,
    privateKeyPem: creds.privateKeyPem,
    pcBindingId: creds.pcBindingId || "",
    email: creds.email || "",
    phone: creds.phone || "",
    accountId: `${label} · ${site.regionLabel}`,
    uid: creds.userId,
    ...(note ? { note } : {}),
  }
}

// ---- models ----------------------------------------------------------------------

function variants(efforts) {
  return Object.fromEntries((efforts ?? []).map((e) => [e, { reasoningEffort: e }]))
}

function configModelRow(m) {
  const efforts = Array.isArray(m.efforts) ? m.efforts : []
  const vision = !!m.vision
  return {
    name: m.id,
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    tool_call: true,
    attachment: vision,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    reasoning: efforts.length > 0,
    variants: variants(efforts),
  }
}

function runtimeModelRow(site, providerId, m) {
  const efforts = Array.isArray(m.efforts) ? m.efforts : []
  const reasoning = efforts.length > 0
  const vision = !!m.vision
  return {
    id: m.id,
    providerID: providerId,
    name: m.id,
    api: { id: m.id, url: site.base, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: vision,
      toolcall: true,
      input: { text: true, image: vision, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variants(efforts),
    free: false,
    rate: Number(m.multiplier) || 0,
    rateWas: 0,
  }
}

// liveModelRows maps the vendor's /official/v1/models entries onto model rows.
// The list is the source of truth for reasoning support: a model that has no
// supported_reasoning_efforts (gpt-6.2-sol) is not a reasoning model and must
// not be offered any reasoning level (sending reasoning_effort to it answers
// 400 INVALID_MODEL_PARAMETER). The endpoint carries no modality field, so
// vision comes from the static table above (verified against the real API).
function liveModelRows(site, list) {
  const known = new Map(site.models.map((m) => [m.id, m]))
  return list
    .filter((x) => x && typeof x.id === "string" && x.id)
    .map((x) => {
      const k = known.get(x.id)
      const rawEfforts = Array.isArray(x.supported_reasoning_efforts) ? x.supported_reasoning_efforts : null
      const efforts =
        rawEfforts && x.reasoning !== false ? rawEfforts.filter((e) => typeof e === "string" && e.trim()) : []
      const vendorDefault =
        typeof x.default_reasoning_effort === "string" && efforts.includes(x.default_reasoning_effort)
          ? x.default_reasoning_effort
          : undefined
      const defaultEffort = vendorDefault ?? (efforts.includes(k?.defaultEffort) ? k.defaultEffort : undefined)
      const multiplier = Number(x.multiplier)
      return {
        id: x.id,
        context: x.max_input_tokens ?? k?.context ?? 0,
        output: x.max_output_tokens ?? k?.output ?? 0,
        vision: !!k?.vision,
        efforts,
        defaultEffort,
        multiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : k?.multiplier ?? 0,
      }
    })
}

async function fetchModelList(site, creds) {
  const r = await api(site, creds, "GET", "/official/v1/models")
  if (r.status === 401 || r.status === 403) {
    throw Object.assign(new Error(`${site.name} 拒绝了这个账号的请求（HTTP ${r.status}）`), { signIn: "expired" })
  }
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.data)) throw new Error(`${site.name} 没有返回模型列表（HTTP ${r.status}）`)
  const rows = liveModelRows(site, r.json.data)
  LIVE_EFFORTS.set(site.id, new Map(rows.map((m) => [m.id, m.efforts])))
  return rows
}

// ---- check-in ----------------------------------------------------------------------

function nextUtcMidnight() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10)
}

// Ineligibility reasons the growth endpoint may report in state.ineligibility_reason.
const INELIGIBLE_REASONS = {
  ELIGIBILITY_NOT_ESTABLISHED: "账号尚未满足签到条件（需先在已绑定的电脑上正常使用）",
  NO_ACTIVE_PC: "没有处于活跃状态的已绑定电脑",
  PC_INACTIVE: "已绑定的电脑当前不活跃",
}

function ineligibleText(reason) {
  if (!reason) return "账号当前不满足签到条件"
  return INELIGIBLE_REASONS[reason] ?? `账号当前不满足签到条件（${reason}）`
}

// doneCredit reads today's reward out of checkin_progress for the "already
// checked in" branch: expected_base_amount + expected_bonus_amount (both are
// strings like "20.00" in the vendor's JSON), else the days[] entry marked
// today_just_done.
function doneCredit(progress) {
  const base = Number(progress?.expected_base_amount)
  if (Number.isFinite(base) && base > 0) {
    const bonus = Number(progress?.expected_bonus_amount)
    return base + (Number.isFinite(bonus) && bonus > 0 ? bonus : 0)
  }
  const day = (Array.isArray(progress?.days) ? progress.days : []).find((x) => x && x.state === "today_just_done")
  const total = Number(day?.total_amount)
  return Number.isFinite(total) && total > 0 ? total : undefined
}

async function checkinOf(site, creds) {
  let d
  try {
    d = await overview(site, creds)
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) {
      return { outcome: "failed", signIn: "expired", message: `登录凭据被拒绝（HTTP ${e.status}），请重新登录` }
    }
    return { outcome: "failed", message: `读取签到状态失败：${String(e?.message ?? e).slice(0, 160)}` }
  }
  const progress = d?.checkin_progress ?? {}
  const state = d?.state ?? {}
  const points = d?.balance?.points
  // The vendor's check-in day is the UTC day (resets at 00:00 UTC = 08:00
  // Beijing); `until` tells magpie when that day turns.
  if (state.checked_in_today || progress.today_checked) {
    const credit = doneCredit(progress)
    const streak = Number(progress.streak_days ?? progress.streak_day ?? 0) || 0
    return {
      outcome: "done",
      ...(credit ? { credit } : {}),
      streak,
      message: `今日已签到${credit ? ` +${credit}` : ""} 积分（连续第 ${streak || "?"} 天，当前积分 ${points ?? "?"}）`,
      until: nextUtcMidnight(),
    }
  }
  let r
  try {
    r = await api(site, creds, "POST", "/user/growth/checkin", {})
  } catch (e) {
    return { outcome: "failed", message: `签到请求失败：${String(e?.message ?? e).slice(0, 160)}` }
  }
  if (r.status === 401 || r.status === 403) {
    return { outcome: "failed", signIn: "expired", message: `登录凭据被拒绝（HTTP ${r.status}），请重新登录` }
  }
  if (r.status === 200 && r.json && r.json.code === 0) {
    const ev = r.json.data ?? {}
    const businessDate = typeof ev.business_date === "string" ? ev.business_date : ""
    // Called on the exact UTC rollover: the vendor may still count the
    // previous day, and the reward returned is yesterday's event (idempotent
    // POST). That is not a claim for today, so report done without claiming.
    if (businessDate && businessDate < todayUtc()) {
      return {
        outcome: "done",
        message: `服务端业务日仍为 ${businessDate}（UTC 尚未换日），稍后重试`,
        until: nextUtcMidnight(),
      }
    }
    const rawCredit = Number(ev.total_amount ?? ev.event?.amount)
    const credit = Number.isFinite(rawCredit) && rawCredit > 0 ? rawCredit : undefined
    const streak = Number(ev.streak_day ?? progress.streak_days ?? 0) || 0
    let nowPoints = points
    try {
      const after = await overview(site, creds)
      nowPoints = after?.balance?.points ?? nowPoints
    } catch {}
    return {
      outcome: "claimed",
      ...(credit ? { credit } : {}),
      streak,
      message: `签到成功，+${credit ?? "?"} 积分（连续第 ${streak || "?"} 天，当前积分 ${nowPoints ?? "?"}）`,
      until: nextUtcMidnight(),
    }
  }
  const code = r.json?.code
  const msg = r.json?.msg || String(r.text || "").slice(0, 120)
  const ineligible = state.can_checkin === false || /ineligib|not eligible|不符合|无法参与|未满足/i.test(msg)
  if (ineligible) {
    return {
      outcome: "ineligible",
      message: `${ineligibleText(state.ineligibility_reason)}：${msg}`.slice(0, 300),
      until: nextUtcMidnight(),
    }
  }
  return {
    outcome: "failed",
    message: `签到失败（HTTP ${r.status}${code != null ? `，code ${code}` : ""}）：${msg}`.slice(0, 300),
    until: nextUtcMidnight(),
  }
}

// ---- usage (Magpie quota card) ------------------------------------------------------

function windowName(seconds) {
  const n = Number(seconds)
  if (!Number.isFinite(n)) return "窗口"
  if (n === 18000) return "5 小时请求点数"
  if (n === 604800) return "7 天请求点数"
  if (n % 86400 === 0) return `${n / 86400} 天请求点数`
  if (n % 3600 === 0) return `${n / 3600} 小时请求点数`
  return `${Math.round(n / 60)} 分钟请求点数`
}

async function usageOf(site, creds) {
  let d
  try {
    d = await overview(site, creds)
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) return { plan: site.name, windows: [], error: "登录凭据被拒绝，请重新登录", signIn: "expired" }
    return { plan: site.name, windows: [], error: `积分总览读取失败：${String(e?.message ?? e).slice(0, 160)}`, signIn: "kept" }
  }
  const windows = []
  for (const w of d?.balance?.windows ?? []) {
    const limit = Number(w.limit) || 0
    const used = Number(w.used) || 0
    if (!limit) continue
    windows.push({
      name: windowName(w.window_seconds),
      used: Math.min(100, (used * 100) / limit),
      ...(w.reset_at ? { resetsAt: w.reset_at } : {}),
      display: `${Math.round(used).toLocaleString("en-US")} / ${Math.round(limit).toLocaleString("en-US")}`,
      amount: used,
      limit,
      unit: "credits",
      ...(Number.isFinite(Number(w.window_seconds)) ? { span: Number(w.window_seconds) } : {}),
    })
  }
  const progress = d?.checkin_progress ?? {}
  const balance = Number(d?.balance?.points ?? 0)
  return {
    plan: `积分 ${balance.toLocaleString("en-US")} · 连签 ${progress.streak_days ?? 0} 天`,
    windows,
    ...(d?.balance?.as_of ? { readAt: d.balance.as_of } : {}),
    signIn: "kept",
  }
}

// ---- the plugin ------------------------------------------------------------------------

function makePlugin(site) {
  return async () => ({
    async config(cfg) {
      cfg.provider ??= {}
      const p = (cfg.provider[site.id] ??= {})
      p.name ??= site.name
      p.npm ??= NPM
      p.api ??= site.base
      p.models = {
        ...Object.fromEntries(site.models.map((m) => [m.id, configModelRow(m)])),
        ...(p.models ?? {}),
      }
    },

    auth: {
      provider: site.id,

      methods: [
        {
          type: "oauth",
          label: `从本机 BosAgent ${site.regionLabel} 导入`,
          authorize: async () => ({
            url: "",
            instructions: `读取本机已登录的 ${site.name} 会话，导入后不再需要安装或运行 BosAgent。`,
            method: "auto",
            async callback() {
              const got = await readBosAgentSession(site)
              if (got.error) return { type: "failed", error: got.error }
              const v = await verifyCreds(site, got.creds)
              if (!v.ok) return { type: "failed", error: v.error }
              return successResult(site, got.creds, v.networkError ? "导入完成（校验时网络异常，将在使用时联网验证）" : undefined)
            },
          }),
        },
        {
          type: "api",
          keyless: true,
          label: `粘贴 BosAgent ${site.regionLabel} 凭据 JSON`,
          prompts: [
            {
              type: "text",
              key: "creds",
              message: "粘贴凭据 JSON：{userId, deviceId, privateKeyPem, pcBindingId}",
              placeholder: '{"userId":"…","deviceId":"…","privateKeyPem":"-----BEGIN PRIVATE KEY-----…","pcBindingId":"…"}',
            },
          ],
          authorize: async (inputs) => {
            const parsed = normalizePasted(inputs?.creds ?? "")
            if (parsed.error) return { type: "failed", error: parsed.error }
            const v = await verifyCreds(site, parsed.creds)
            if (!v.ok) return { type: "failed", error: v.error }
            const label = parsed.creds.accountId || parsed.creds.userId
            return {
              type: "success",
              key: JSON.stringify(parsed.creds),
              metadata: {
                accountId: `${label} · ${site.regionLabel}`,
                uid: parsed.creds.userId,
                source: "bosagent-device",
                region: site.region,
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        if (!creds) return {}
        return {
          baseURL: site.base,
          apiKey: "bos-ecc-v2",
          async fetch(input, init) {
            const req = input instanceof Request ? input : new Request(input, init)
            const url = new URL(req.url)
            const method = (req.method || "GET").toUpperCase()
            let bodyText = ""
            if (method !== "GET" && method !== "HEAD") {
              try {
                bodyText = await req.clone().text()
              } catch {
                bodyText = ""
              }
            }
            const current = credsOf(await getAuth()) || creds
            const headers = new Headers(req.headers)
            // Sign exactly what is sent: a non-reasoning model never gets a
            // reasoning_effort field from an upstream catalog that thinks the
            // model id is an OpenAI reasoning model.
            const outgoingBody = stripUnsupportedReasoning(site, bodyText)
            const signed = signHeaders(site, current, method, url.pathname + url.search, outgoingBody)
            for (const [k, v] of Object.entries(signed)) headers.set(k, v)
            if (!headers.has("content-type")) headers.set("content-type", "application/json")
            if (!headers.has("Idempotency-Key")) headers.set("Idempotency-Key", globalThis.crypto.randomUUID())
            const out = new Request(url.toString(), {
              method,
              headers,
              body: outgoingBody ? outgoingBody : undefined,
              signal: req.signal,
            })
            return fetch(out)
          },
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        const creds = credsOf(auth)
        if (!creds) return { outcome: "failed", message: "账号未登录" }
        const result = await checkinOf(site, creds)
        // keep the last known balance / streak in the usage card fresh
        return result
      },

      usage(getAuth) {
        return (async () => {
          const auth = await getAuth()
          const creds = credsOf(auth)
          if (!creds) return { plan: site.name, windows: [] }
          return usageOf(site, creds)
        })()
      },
    },

    provider: {
      id: site.id,
      async models(provider, { auth } = {}) {
        const creds = credsOf(auth)
        if (!creds) return provider?.models ?? {}
        try {
          const list = await fetchModelList(site, creds)
          if (!list.length) return provider?.models ?? {}
          return Object.fromEntries(list.map((m) => [m.id, runtimeModelRow(site, provider?.id ?? site.id, m)]))
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return provider?.models ?? {}
        }
      },
    },
  })
}

export const BosAgentAuthPlugin = makePlugin(SITES["bosagent-cn"])
export const BosAgentGlobalAuthPlugin = makePlugin(SITES["bosagent-global"])

// exported for tests / local tooling (not a plugin: only the two above are
// functions at the top level the host collects? keep internals on an object)
export const _internal = {
  SITES,
  normTarget,
  canonicalString,
  signHeaders,
  credsOf,
  normalizePasted,
  readBosAgentSession,
  overview,
  checkinOf,
  usageOf,
  fetchModelList,
  nextUtcMidnight,
  todayUtc,
  configModelRow,
  runtimeModelRow,
  liveModelRows,
  doneCredit,
  stripUnsupportedReasoning,
}

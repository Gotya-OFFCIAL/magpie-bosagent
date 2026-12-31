import test from "node:test"
import assert from "node:assert/strict"
import { generateKeyPairSync, createHash, verify as cryptoVerify } from "node:crypto"
import { BosAgentAuthPlugin, BosAgentGlobalAuthPlugin, _internal } from "../index.mjs"
import * as opencode from "../opencode.mjs"

const { normTarget, canonicalString, signHeaders, normalizePasted, credsOf, nextUtcMidnight, SITES, configModelRow, runtimeModelRow, liveModelRows, doneCredit, checkinOf, stripUnsupportedReasoning } = _internal

test("opencode.mjs exports only the two plugin functions", () => {
  const fns = Object.values(opencode)
  assert.equal(fns.length, 2)
  assert.ok(fns.every((f) => typeof f === "function"))
  assert.ok(opencode.BosAgentAuthPlugin)
  assert.ok(opencode.BosAgentGlobalAuthPlugin)
})

test("normTarget sorts query parameters by name then value", () => {
  assert.equal(
    normTarget("/user/v2/setting?last_timestamp=1798726415176&extend_setting_version=1798708087181"),
    "/user/v2/setting?extend_setting_version=1798708087181&last_timestamp=1798726415176",
  )
  assert.equal(normTarget("/user/growth/overview"), "/user/growth/overview")
  assert.equal(normTarget("/a?b=2&a=2&a=1"), "/a?a=1&a=2&b=2")
  assert.equal(normTarget("/a?"), "/a")
})

test("canonicalString is the BOS-AUTH-V2 signing text", () => {
  const body = '{"device_name":"PC"}'
  const canon = canonicalString({ userId: "1001", deviceId: "2002" }, "post", "/p?b=2&a=1", body, 1700000000)
  const expected = [
    "BOS-AUTH-V2",
    "1001",
    "2002",
    "1700000000",
    "POST",
    "/p?a=1&b=2",
    createHash("sha256").update(body).digest("hex"),
  ].join("\n")
  assert.equal(canon, expected)
  // empty body: the well-known sha256 of ""
  assert.ok(
    canonicalString({ userId: "1", deviceId: "2" }, "GET", "/x", "", 1).endsWith(
      "\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ),
  )
})

test("signHeaders produces an ECDSA P-256 signature the canonical string verifies with", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const creds = {
    userId: "7725421670327936108",
    deviceId: "7725421670327936128",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  }
  const site = SITES["bosagent-global"]
  const h = signHeaders(site, creds, "POST", "/official/v1/chat/completions", '{"model":"m"}')
  assert.equal(h["x-auth-type"], "ecc_p256_v2")
  assert.equal(h["x-user-id"], creds.userId)
  assert.equal(h["x-device-id"], creds.deviceId)
  assert.equal(h["device-id"], creds.deviceId)
  assert.match(h["bos-nonce"], /^[A-Za-z0-9]{6}$/)
  const sig = Buffer.from(h["x-sign"], "base64url")
  assert.equal(sig.length, 64)
  const canon = canonicalString(creds, "POST", "/official/v1/chat/completions", '{"model":"m"}', h["x-timestamp"])
  assert.ok(
    cryptoVerify("sha256", Buffer.from(canon, "utf8"), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig),
    "signature must verify over the canonical string",
  )
})

test("normalizePasted / credsOf handle both auth shapes", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----"
  const parsed = normalizePasted(JSON.stringify({ userId: "11", deviceId: "22", privateKeyPem: pem, pcBindingId: "9" }))
  assert.ok(parsed.creds)
  assert.equal(parsed.creds.deviceId, "22")
  assert.equal(parsed.creds.pcBindingId, "9")
  assert.ok(normalizePasted("not json").error)
  assert.ok(normalizePasted(JSON.stringify({ userId: "1" })).error)

  const oauth = credsOf({ type: "oauth", userId: "1", deviceId: "2", privateKeyPem: pem, pcBindingId: "3" })
  assert.equal(oauth.userId, "1")
  const api = credsOf({ type: "api", key: JSON.stringify(parsed.creds) })
  assert.equal(api.deviceId, "22")
  assert.equal(credsOf({ type: "oauth" }), null)
})

test("nextUtcMidnight is the next 00:00 UTC", () => {
  const s = nextUtcMidnight()
  assert.match(s, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/)
  assert.ok(Date.parse(s) > Date.now())
  assert.ok(Date.parse(s) - Date.now() <= 24 * 3600 * 1000)
})

test("both plugins configure a provider, auth hooks and models", async () => {
  for (const [mk, id, base, minModels] of [
    [BosAgentAuthPlugin, "bosagent-cn", "https://bos-agent-api.bosagent.cn/official/v1", 6],
    [BosAgentGlobalAuthPlugin, "bosagent-global", "https://bos-agent-api.bosagent.ai/official/v1", 2],
  ]) {
    const plugin = await mk({})
    const cfg = {}
    await plugin.config(cfg)
    const p = cfg.provider[id]
    assert.equal(p.name, SITES[id].name)
    assert.equal(p.npm, "@ai-sdk/openai-compatible")
    assert.equal(p.api, base)
    assert.ok(Object.keys(p.models).length >= minModels)
    assert.ok(p.models["DeepSeek-V4.1-Flash"])
    assert.equal(plugin.auth.provider, id)
    assert.equal(plugin.auth.methods.length, 2)
    assert.equal(typeof plugin.auth.checkin, "function")
    assert.equal(typeof plugin.auth.usage, "function")
    assert.equal(typeof plugin.auth.loader, "function")
    assert.equal(plugin.provider.id, id)
    assert.equal(typeof plugin.provider.models, "function")
    // an unsigned auth yields no loader options, not a throw
    const opts = await plugin.auth.loader(async () => null)
    assert.deepEqual(opts, {})
  }
})

test("configModelRow maps reasoning efforts to variants and vision to attachment", () => {
  const row = configModelRow({ id: "m", context: 100, output: 10, vision: true, efforts: ["low", "high"] })
  assert.equal(row.limit.context, 100)
  assert.equal(row.attachment, true)
  assert.deepEqual(row.modalities, { input: ["text", "image"], output: ["text"] })
  assert.equal(row.reasoning, true)
  assert.deepEqual(row.variants, { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } })
  const plain = configModelRow({ id: "s", context: 10, output: 5, vision: true, efforts: [] })
  assert.equal(plain.reasoning, false)
  assert.deepEqual(plain.variants, {})
  assert.equal(plain.attachment, true)
})

test("liveModelRows follows the vendor list strictly: gpt-6.2-sol has no reasoning levels", () => {
  const site = SITES["bosagent-cn"]
  const vendor = [
    // exactly what /official/v1/models returns for gpt-6.2-sol: no reasoning fields at all
    { id: "gpt-6.2-sol", object: "model", owned_by: "bos", multiplier: "13.71", max_input_tokens: 1058575, max_output_tokens: 32768 },
    {
      id: "DeepSeek-V4.1-Flash",
      reasoning: true,
      reasoning_required: true,
      supported_reasoning_efforts: ["low", "high", "xhigh", "max"],
      default_reasoning_effort: "high",
      multiplier: "1.00",
      max_input_tokens: 524287,
      max_output_tokens: 524288,
    },
    {
      id: "GLM-5.3-Flash",
      reasoning: true,
      reasoning_required: true,
      supported_reasoning_efforts: ["low", "medium", "high"],
      default_reasoning_effort: "medium",
      multiplier: "1.00",
      max_input_tokens: 524287,
      max_output_tokens: 524288,
    },
    // a brand new model absent from the static table: only the vendor's fields count
    { id: "new-model", reasoning: false, multiplier: "2.5", max_input_tokens: 1000, max_output_tokens: 100 },
  ]
  const rows = Object.fromEntries(liveModelRows(site, vendor).map((m) => [m.id, m]))
  assert.deepEqual(rows["gpt-6.2-sol"].efforts, [])
  assert.equal(rows["gpt-6.2-sol"].defaultEffort, undefined)
  assert.equal(rows["gpt-6.2-sol"].multiplier, 13.71)
  assert.equal(rows["gpt-6.2-sol"].vision, true)
  assert.deepEqual(rows["DeepSeek-V4.1-Flash"].efforts, ["low", "high", "xhigh", "max"])
  assert.equal(rows["DeepSeek-V4.1-Flash"].defaultEffort, "high")
  assert.deepEqual(rows["GLM-5.3-Flash"].efforts, ["low", "medium", "high"])
  assert.equal(rows["GLM-5.3-Flash"].defaultEffort, "medium")
  assert.equal(rows["new-model"].efforts.length, 0)
  assert.equal(rows["new-model"].vision, false)
  assert.equal(rows["new-model"].multiplier, 2.5)

  // runtime row: variants / reasoning / image input all derive from those fields
  const sol = runtimeModelRow(site, site.id, rows["gpt-6.2-sol"])
  assert.equal(sol.capabilities.reasoning, false)
  assert.deepEqual(sol.variants, {})
  assert.equal(sol.capabilities.attachment, true)
  assert.equal(sol.capabilities.input.image, true)
  const ds = runtimeModelRow(site, site.id, rows["DeepSeek-V4.1-Flash"])
  assert.equal(ds.capabilities.reasoning, true)
  assert.deepEqual(Object.keys(ds.variants), ["low", "high", "xhigh", "max"])
  assert.equal(ds.rate, 1)
})

test("stripUnsupportedReasoning drops reasoning_effort only for non-reasoning models", () => {
  const site = SITES["bosagent-cn"]
  const sol = JSON.stringify({ model: "gpt-6.2-sol", messages: [], reasoning_effort: "high" })
  assert.equal(stripUnsupportedReasoning(site, sol), JSON.stringify({ model: "gpt-6.2-sol", messages: [] }))
  const ds = JSON.stringify({ model: "DeepSeek-V4.1-Flash", messages: [], reasoning_effort: "high" })
  assert.equal(stripUnsupportedReasoning(site, ds), ds)
  const unknown = JSON.stringify({ model: "whatever", reasoning_effort: "high" })
  assert.equal(stripUnsupportedReasoning(site, unknown), unknown)
  assert.equal(stripUnsupportedReasoning(site, ""), "")
  assert.equal(stripUnsupportedReasoning(site, "not json"), "not json")
})

test("doneCredit reads today's reward from checkin_progress", () => {
  assert.equal(doneCredit({ expected_base_amount: "20.00", expected_bonus_amount: "0.00" }), 20)
  assert.equal(doneCredit({ expected_base_amount: "100.00", expected_bonus_amount: "100.00" }), 200)
  assert.equal(doneCredit({ days: [{ day: 1, state: "locked" }, { day: 2, state: "today_just_done", total_amount: "50.00" }] }), 50)
  assert.equal(doneCredit({}), undefined)
})

function fakeFetch(responses) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" })
    const next = responses.shift()
    if (!next) throw new Error("unexpected fetch: " + url)
    const body = typeof next === "string" ? next : JSON.stringify(next)
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

const fakeCreds = {
  userId: "1",
  deviceId: "2",
  privateKeyPem: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }),
}

test("checkinOf reports done with today's credit and the next UTC midnight", async () => {
  const site = SITES["bosagent-cn"]
  const f = fakeFetch([
    {
      code: 0,
      data: {
        state: { checked_in_today: true, can_checkin: false },
        balance: { points: "10619.55" },
        checkin_progress: { streak_days: 1, today_checked: true, expected_base_amount: "20.00", expected_bonus_amount: "0.00" },
      },
    },
  ])
  try {
    const r = await checkinOf(site, fakeCreds)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 20)
    assert.equal(r.streak, 1)
    assert.match(r.message, /今日已签到 \+20 积分/)
    assert.equal(r.until, nextUtcMidnight())
    assert.equal(f.calls.length, 1)
    assert.match(f.calls[0].url, /\/user\/growth\/overview$/)
  } finally {
    f.restore()
  }
})

test("checkinOf claims on a fresh UTC day and re-reads the new balance", async () => {
  const site = SITES["bosagent-global"]
  const today = new Date().toISOString().slice(0, 10)
  const f = fakeFetch([
    {
      code: 0,
      data: {
        state: { checked_in_today: false, can_checkin: true },
        balance: { points: "2099.94" },
        checkin_progress: { streak_days: 1, today_checked: false },
      },
    },
    {
      code: 0,
      data: { business_date: today, total_amount: "100.00", streak_day: 2, event: { amount: "100.00" } },
    },
    { code: 0, data: { state: {}, balance: { points: "2199.94" }, checkin_progress: {} } },
  ])
  try {
    const r = await checkinOf(site, fakeCreds)
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 100)
    assert.equal(r.streak, 2)
    assert.match(r.message, /签到成功，\+100 积分/)
    assert.match(r.message, /当前积分 2199\.94/)
    assert.equal(r.until, nextUtcMidnight())
    assert.equal(f.calls.length, 3)
    assert.equal(f.calls[1].method, "POST")
  } finally {
    f.restore()
  }
})

test("checkinOf treats yesterday's idempotent event as done, not a claim", async () => {
  const site = SITES["bosagent-cn"]
  const f = fakeFetch([
    { code: 0, data: { state: { checked_in_today: false }, balance: { points: "1" }, checkin_progress: {} } },
    { code: 0, data: { business_date: "2020-01-01", total_amount: "20.00", streak_day: 1 } },
  ])
  try {
    const r = await checkinOf(site, fakeCreds)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, undefined)
    assert.match(r.message, /2020-01-01/)
    assert.equal(f.calls.length, 2)
  } finally {
    f.restore()
  }
})

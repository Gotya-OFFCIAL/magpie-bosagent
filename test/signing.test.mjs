import test from "node:test"
import assert from "node:assert/strict"
import { generateKeyPairSync, createHash, verify as cryptoVerify } from "node:crypto"
import { BosAgentAuthPlugin, BosAgentGlobalAuthPlugin, _internal } from "../index.mjs"
import * as opencode from "../opencode.mjs"

const { normTarget, canonicalString, signHeaders, normalizePasted, credsOf, nextUtcMidnight, SITES, configModelRow } = _internal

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

test("configModelRow maps reasoning efforts to variants", () => {
  const row = configModelRow({ id: "m", context: 100, output: 10, efforts: ["low", "high"] })
  assert.equal(row.limit.context, 100)
  assert.deepEqual(row.variants, { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } })
})

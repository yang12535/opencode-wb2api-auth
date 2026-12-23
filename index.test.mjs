import { describe, expect, test } from "bun:test"
import { Wb2ApiAuthPlugin, _internal } from "./index.mjs"

const baseURL = "http://127.0.0.1:17863/v1"
const auth = { type: "api", key: "test-secret", metadata: { baseURL } }
const catalog = [
  {
    id: "cn:fast-model",
    name: "快速",
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 300000, output: 48000 },
    tool_call: true,
    reasoning: true,
    supported_reasoning_levels: [{ effort: "medium" }],
    credits: "x0.15",
  },
  {
    id: "global:deep-model",
    modalities: { input: ["text"], output: ["text"] },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }],
  },
  { id: "cn:hunyuan-image-alpha", modalities: { input: ["text"], output: ["image"] }, image_generation: true },
  { id: "cn:minimax-video-h3", modalities: { input: ["text"], output: ["video"] }, video_generation: true },
]

function pluginWith(fetcher) {
  return Wb2ApiAuthPlugin({}, { fetcher })
}

function modelsResponse(data = catalog, status = 200) {
  return new Response(JSON.stringify({ object: "list", data }), { status, headers: { "content-type": "application/json" } })
}

describe("URL", () => {
  test("accepts private IPv6 and rejects public hostnames that look like IPv6 prefixes", () => {
    for (const host of ["[fd12::1]", "[fe80::1]", "[::1]"])
      expect(_internal.normalizeBaseURL("http://" + host)).toContain("/v1")
    for (const host of ["fc.example.com", "fd1.example.org", "fe80.example.net", "[2001:db8::1]"])
      expect(() => _internal.normalizeBaseURL("http://" + host)).toThrow("HTTPS")
  })

  test("rejects empty query and fragment delimiters", () => {
    for (const suffix of ["?", "#"]) expect(() => _internal.normalizeBaseURL(baseURL + suffix)).toThrow()
  })

  test("normalizes root and /v1", () => {
    expect(_internal.normalizeBaseURL("http://127.0.0.1:7863")).toBe("http://127.0.0.1:7863/v1")
    expect(_internal.normalizeBaseURL("http://gateway-host:7863/v1/")).toBe("http://gateway-host:7863/v1")
    expect(_internal.normalizeBaseURL("https://wb2api.example.com")).toBe("https://wb2api.example.com/v1")
    expect(_internal.rootURL(baseURL)).toBe("http://127.0.0.1:17863")
  })

  test("allows private and Tailscale HTTP but rejects public HTTP", () => {
    expect(_internal.normalizeBaseURL("http://100.64.0.10:7863")).toContain("/v1")
    expect(_internal.normalizeBaseURL("http://192.168.1.20:7863")).toContain("/v1")
    expect(() => _internal.normalizeBaseURL("http://example.com:7863")).toThrow("HTTPS")
    expect(() => _internal.normalizeBaseURL("https://user:pass@example.com")).toThrow("账号")
    expect(() => _internal.normalizeBaseURL("http://127.0.0.1:7863/v1/models")).toThrow("/v1")
  })
})

describe("provider", () => {
  test("a redirect explains how to check the port without forwarding the key", async () => {
    const hooks = await pluginWith(async (_, init) => {
      expect(init.redirect).toBe("error")
      throw new Error("UnexpectedRedirect fetching mock")
    })
    const result = await hooks.auth.methods[0].authorize({ baseURL, apiKey: auth.key })
    expect(result.type).toBe("failed")
    expect(result.error).toContain("7863")
    expect(result.error).not.toContain(auth.key)
  })

  test("sign-in validates the live catalog and saves per-instance settings", async () => {
    let request
    const hooks = await pluginWith(async (url, init) => {
      request = { url, init }
      return modelsResponse([catalog[0]])
    })
    const result = await hooks.auth.methods[0].authorize({ baseURL: "http://127.0.0.1:17863", apiKey: "Bearer test-secret" })
    expect(result).toEqual({ type: "success", key: "test-secret", metadata: { baseURL, email: "127.0.0.1:17863" } })
    expect(request.url).toBe(`${baseURL}/models`)
    expect(request.init.headers.authorization).toBe("Bearer test-secret")
  })

  test("loader returns the account URL and key", async () => {
    const hooks = await pluginWith(async () => modelsResponse())
    expect(await hooks.auth.loader(async () => auth)).toEqual({ baseURL, apiKey: "test-secret" })
  })

  test("maps live capabilities and filters media models", async () => {
    const hooks = await pluginWith(async () => modelsResponse())
    const models = await hooks.provider.models({ models: {} }, { auth })
    expect(Object.keys(models)).toEqual(["cn:fast-model", "global:deep-model"])
    expect(models["cn:fast-model"].api).toEqual({ id: "cn:fast-model", url: baseURL, npm: _internal.CHAT })
    expect(models["cn:fast-model"].also).toBeUndefined()
    expect(models["cn:fast-model"].limit).toEqual({ context: 300000, output: 48000 })
    expect(models["cn:fast-model"].capabilities.input.image).toBe(true)
    expect(models["cn:fast-model"].capabilities.toolcall).toBe(true)
    expect(models["cn:fast-model"].variants).toEqual({ medium: { reasoningEffort: "medium" } })
    expect(models["cn:fast-model"].rate).toBe("x0.15")
    expect(Object.keys(models["global:deep-model"].variants)).toEqual(["none", "low", "high"])
  })

  test("preserves a successful empty list", async () => {
    const emptyHooks = await pluginWith(async () => modelsResponse([]))
    expect(await emptyHooks.provider.models({ models: { old: { id: "old" } } }, { auth })).toEqual({})
  })

  test("failed discovery throws so Magpie retains its previous list", async () => {
    const hooks = await pluginWith(async () => modelsResponse([], 503))
    expect(hooks.provider.models({ models: {} }, { auth })).rejects.toThrow("HTTP 503")
    const unauthorized = await pluginWith(async () => modelsResponse([], 401))
    expect(unauthorized.provider.models({ models: {} }, { auth })).rejects.toMatchObject({ signIn: "expired" })
  })
})

describe("usage", () => {
  test("reads aggregate and per-realm pool credits without inventing reset times", async () => {
    let requestURL
    const status = {
      total: 3,
      healthy: 3,
      credits: {
        available: 4200,
        quota: 9500,
        by_realm: {
          cn: { available: 3000, quota: 8000 },
          global: { available: 1200, quota: 1500 },
        },
      },
    }
    const hooks = await pluginWith(async (url) => {
      requestURL = url
      return new Response(JSON.stringify(status), { headers: { "content-type": "application/json" } })
    })
    const usage = await hooks.auth.usage(async () => auth)
    expect(requestURL).toBe("http://127.0.0.1:17863/status")
    expect(usage.plan).toBe("WorkBuddy 账号池 · 3/3 健康")
    expect(usage.windows[0]).toMatchObject({ balance: 4200, balanceText: "4,200 / 9,500 credits" })
    expect(usage.windows[0].resetsAt).toBeUndefined()
    expect(usage.windows.slice(1).every((window) => window.aside)).toBe(true)
  })

  test("does not turn unknown credits into zero", () => {
    expect(_internal.usageOf({ total: 1, healthy: 1, credits: {} }).windows).toEqual([])
  })

  test("only authentication failures expire the sign-in", async () => {
    const hooks = await pluginWith(async () => new Response("no", { status: 401 }))
    expect(await hooks.auth.usage(async () => auth)).toMatchObject({ signIn: "expired" })
    const unavailable = await pluginWith(async () => new Response("no", { status: 503 }))
    expect(await unavailable.auth.usage(async () => auth)).toMatchObject({ signIn: "kept" })
  })
})

describe("regional credit expiry", () => {
  const now = Date.parse("2026-12-20T12:00:00+08:00")
  const after = h => new Date(now + h * 3600000).toISOString()
  const pack = (h, remain = 10) => ({ expires_at: after(h), remain })
  const account = (realm, ...buckets) => ({ realm, credits: 100, credits_expiry_buckets: buckets })
  const pool = (...accounts) => ({
    accounts, credits: { available: 250, by_realm: { cn: { available: 150 }, global: { available: 100 } } },
  })
  const windows = (status, freePriority = true) => _internal.usageOf(status, { now, freePriority }).windows

  test("scopes expiry to each wallet, merging identical deadlines only", () => {
    const status = pool(account("cn", pack(40), pack(12, 3)), account("cn", pack(12, 6)),
      account("cn", pack(13, 5)), account("global", pack(1, 50)))
    const [total, cn, global] = windows(status, false)
    expect(total.aside).toBe(true)
    expect(total.balance).toBeUndefined()
    expect(cn).toMatchObject({ balance: 150, model: "cn:", runsOut: 9, runsOutAt: after(12) })
    expect(global).toMatchObject({ balance: 100, model: "global:", runsOut: 50, runsOutAt: after(1) })
    expect([cn, global].every(w => !w.free && !w.resetsAt)).toBe(true)
  })

  test("only promotes confirmed grants within 24h and rolls to the next bucket", () => {
    const status = pool(account("cn", pack(24), pack(60)), account("global", pack(25)))
    const [, cn, global] = windows(status)
    expect(cn.free).toBe(true)
    expect(global.free).toBeUndefined()
    const next = _internal.usageOf(status, { now: Date.parse(after(24)), freePriority: true }).windows
    expect(next[1].runsOutAt).toBe(after(60))
    expect(next[1].free).toBeUndefined()
    expect(next[2].free).toBe(true)
  })

  test("falls back to legacy earliest fields without double counting", () => {
    const legacy = { realm: "global", credits: 80, credits_earliest_expiry: after(1), credits_earliest_remaining: 50 }
    expect(windows(pool(legacy))[2].runsOut).toBe(50)
    expect(windows(pool({ ...legacy, credits_expiry_buckets: [pack(1, 4)] }))[2].runsOut).toBe(4)
    expect(windows(pool({ ...legacy, credits_expiry_buckets: [pack(1, 0)] }))[2].runsOut).toBeUndefined()
  })

  test("skips disabled, expired, empty, ambiguous and unknown entries", () => {
    const status = pool(null, { ...account("cn", pack(1)), disabled: true },
      account("cn", null, { expires_at: "2026-12-21", remain: 40 }, pack(-1), pack(0), pack(2, 0)),
      account("other", pack(1)), { ...account("global", pack(1)), credits: 0, credits_raw: 80 })
    expect(windows(status).every(w => !w.runsOutAt && !w.free)).toBe(true)
  })

  test("caps stale snapshots by account and realm balances", () => {
    const status = pool({ ...account("cn", pack(1, 300)), credits: 7 }, account("global", pack(1)))
    status.credits.by_realm.global.available = 3
    expect(windows(status).map(w => w.runsOut)).toEqual([undefined, 7, 3])
    status.credits.by_realm.global.available = 0
    expect(windows(status)[2]).toEqual({ name: "Global 积分", balance: 0, balanceText: "0 credits", model: "global:", unit: "credits" })
  })

  test("shows estimates and unavailable credits without routing on them", () => {
    for (const flags of [{ cooling: true }, { reserve_blocked: true }, { daily_credit_capped: true },
      { paused: true }]) {
      const ws = windows(pool({ ...account("cn", pack(1)), ...flags }))
      expect(ws[2].display).toContain("暂不可调度")
      expect(ws.every(w => !w.runsOutAt && !w.free)).toBe(true)
    }
    const ws = windows(pool(account("cn", { ...pack(1), estimated: true })))
    expect(ws[2].display).toContain("2026-12-20 13:00 北京时间（推算）")
    expect(ws[1].runsOutAt).toBeUndefined()
    expect(ws[1].free).toBeUndefined()
  })

  test("reports the batch share and surviving balance even at full concurrency", () => {
    const status = pool({ ...account("global", pack(9, 3)), credits: 1178, in_flight: 2, in_flight_max: 2 })
    status.credits.by_realm.global = { available: 1178, quota: 1225 }
    const wallet = windows(status)[2]
    expect(wallet).toMatchObject({
      limit: 1225, amount: 47, balance: 1178, runsOut: 3, outlasts: 1175, free: true,
    })
    expect(wallet.used).toBeCloseTo(100 * 47 / 1225)
    expect(wallet.resetsAt).toBeUndefined()
    status.credits.by_realm.global.quota = 0
    expect(windows(status)[2]).toMatchObject({ limit: 1178, used: 0, amount: 0 })
  })

  test("blocked and estimated accounts do not inflate a routable deadline", () => {
    const status = pool({ ...account("cn", pack(1)), paused: true }, account("cn", pack(2, 4)),
      { ...account("cn", pack(2, 8)), cooling: true }, account("cn", { ...pack(2), estimated: true }))
    expect(windows(status)[1]).toMatchObject({ runsOut: 4, runsOutAt: after(2), free: true })
  })

  test("draining the last batch clears expiry without presenting the wallet as a fresh week", () => {
    const status = pool(account("global", pack(9, 0)))
    status.credits.by_realm.global = { available: 1175, quota: 1225 }
    const wallet = windows(status)[2]
    expect(wallet).toMatchObject({ balance: 1175, outlasts: 1175, amount: 50, limit: 1225 })
    expect(wallet.runsOutAt).toBeUndefined()
    expect(wallet.free).toBeUndefined()
  })

  test("only reuses a missing expiry briefly for the same unchanged wallet", () => {
    const cache = new Map()
    const row = { uid: "one", realm: "cn", credits: 100 }
    const read = (extra, seconds = 0) => _internal.usageOf(pool({ ...row, ...extra }),
      { now: now + seconds * 1000, freePriority: true, cache }).windows[1]
    const fresh = { credits_expiry_buckets: [pack(1, 3)] }
    read(fresh)
    expect(read({}, 60)).toMatchObject({ runsOut: 3, free: true })
    expect(read({}, 120).balanceText).toContain("缓存")
    expect(read({}, 180).runsOut).toBeUndefined()
    read({ credits_expiry_buckets: [pack(0.01)] })
    expect(read({}, 37).runsOut).toBeUndefined()
    for (const update of [{ credits: 99 }, { uid: "two" }, { credits_expiry_buckets: [] },
      { credits_earliest_remaining: 0 }, { credits_expiring: 0 }, { disabled: true }, { paused: true }]) {
      read(fresh)
      expect(read(update, 1).runsOut).toBeUndefined()
      expect(read({}, 2).free).toBeUndefined()
    }
    read(fresh)
    expect(read({ credits_expiry_buckets: [pack(40, 30)] }, 1)).toMatchObject({ runsOut: 30, runsOutAt: after(40) })
    expect(read({}, 2).free).toBeUndefined()
  })

  test("usage scopes credits to spending models and forgets expiry after a key change", async () => {
    const row = { uid: "one", realm: "global", credits: 100 }
    let status = pool({ ...row, credits_expiry_buckets: [
      { expires_at: new Date(Date.now() + 3600000).toISOString(), remain: 3 },
    ] })
    const plugin = await Wb2ApiAuthPlugin({ magpie: { account: () => "gateway" } }, {
      fetcher: async (url) => url.endsWith("/v1/models") ? modelsResponse([
        { id: "global:free", promo_factor: 0 }, { id: "global:paid", credits: "x0.11" },
        { id: "cn:other", credits: "x0.00" },
      ]) : Response.json(status),
    })
    const read = async (key) => (await plugin.auth.usage(async () => ({ ...auth, key }))).windows[2]
    expect(await read("first")).toMatchObject({ runsOut: 3, notModels: ["global:free"] })
    const free = (await plugin.auth.usage(async () => ({ ...auth, key: "first" }))).windows.at(-1)
    expect(free).toMatchObject({
      models: ["cn:other", "global:free"], free: true, used: 0, limit: 100, outlasts: 100, unit: "%",
    })
    expect(free.runsOutAt).toBeUndefined()
    expect(free.balance).toBeUndefined()
    status = pool(row)
    expect((await read("first")).runsOut).toBe(3)
    expect((await read("second")).runsOut).toBeUndefined()
  })

  test("reads the Magpie option at quota refresh, off by default", async () => {
    const status = pool(account("cn", { expires_at: new Date(Date.now() + 600000).toISOString(), remain: 5 }))
    let enabled = false
    const hooks = await Wb2ApiAuthPlugin({ magpie: { option: (id, key) =>
      id === "wb2api" && key === "expiring-free" && enabled } }, { fetcher: async () => Response.json(status) })
    expect(hooks.auth.options[0].default).toBe(false)
    expect((await hooks.auth.usage(async () => auth)).windows[1].free).toBeUndefined()
    enabled = true
    expect((await hooks.auth.usage(async () => auth)).windows[1].free).toBe(true)
  })
})

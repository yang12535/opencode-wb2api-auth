import { capacity, laneFetch, limitRows } from "./pool.mjs"
import { startPage } from "./page-server.mjs"

const PROVIDER = "wb2api"
const PROVIDER_NAME = "wb2api 自建网关"
const DEFAULT_BASE_URL = "http://127.0.0.1:7863/v1"
const CHAT = "@ai-sdk/openai-compatible"
const MODALITIES = ["text", "image", "audio", "video", "pdf"]
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])

function privateIPv4(hostname) {
  const parts = hostname.split(".").map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  return (
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
  )
}

function plainHTTPAllowed(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".ts.net") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    (/^[a-z0-9-]+$/.test(host) && !host.includes(".")) ||
    host === "::1" ||
    (host.includes(":") && /^(fc|fd|fe[89ab])/i.test(host)) ||
    privateIPv4(host)
  )
}

function normalizeBaseURL(value) {
  const text = String(value ?? "").trim() || DEFAULT_BASE_URL
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error("请输入有效的 wb2api 地址，例如 http://127.0.0.1:7863/v1")
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    text.includes("?") ||
    text.includes("#")
  ) {
    throw new Error("地址只允许 HTTP(S)，且不能包含账号、密码、查询参数或片段")
  }
  if (!["/", "/v1", "/v1/"].includes(url.pathname)) {
    throw new Error("地址请填写 wb2api 站点根目录或以 /v1 结尾的地址")
  }
  if (url.protocol === "http:" && !plainHTTPAllowed(url.hostname)) {
    throw new Error("公网地址必须使用 HTTPS；回环、内网和 Tailscale 地址可使用 HTTP")
  }
  url.pathname = "/v1"
  return url.href.replace(/\/$/, "")
}

function rootURL(baseURL) {
  return baseURL.slice(0, -3)
}

function baseURLOf(auth) {
  return auth?.metadata?.baseURL ?? auth?.baseURL ?? DEFAULT_BASE_URL
}

async function readJSON(fetcher, auth, path, { root = false, timeout = 15000 } = {}) {
  const baseURL = normalizeBaseURL(baseURLOf(auth))
  const url = (root ? rootURL(baseURL) : baseURL) + path
  const response = await fetcher(url, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${auth.key}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) {
    throw Object.assign(new Error(`wb2api 请求失败（HTTP ${response.status}）`), { status: response.status })
  }
  return response.json()
}

async function listModels(fetcher, auth) {
  const value = await readJSON(fetcher, auth, "/models")
  if (!Array.isArray(value?.data)) throw new Error("wb2api 的 /v1/models 返回格式不正确")
  return value.data
}

function chatModel(model) {
  if (
    !model ||
    typeof model.id !== "string" ||
    !model.id ||
    ["__proto__", "prototype", "constructor"].includes(model.id)
  )
    return false
  if (model.image_generation === true || model.video_generation === true) return false
  const output = model.modalities?.output
  return !Array.isArray(output) || output.includes("text")
}

function effortsOf(model) {
  const levels = []
  for (const item of model.supported_reasoning_levels ?? []) {
    const effort = typeof item === "string" ? item : item?.effort
    if (EFFORTS.has(effort) && !levels.includes(effort)) levels.push(effort)
  }
  if (!levels.length) {
    for (const option of model.reasoning_options ?? []) {
      if (option?.type === "toggle" && !levels.includes("none")) levels.push("none")
      if (option?.type !== "effort") continue
      for (const effort of option.values ?? []) {
        if (EFFORTS.has(effort) && !levels.includes(effort)) levels.push(effort)
      }
    }
  }
  for (const raw of model.reasoning_supported_efforts ?? model.supported_efforts ?? []) {
    const value = raw === "off" ? "none" : raw
    if (EFFORTS.has(value) && !levels.includes(value)) levels.push(value)
  }
  if (
    (model.can_disable_thinking || model.reasoning_options?.some((x) => x.type === "toggle")) &&
    !levels.includes("none")
  )
    levels.unshift("none")
  return levels
}

function rateOf(model) {
  const match = String(model.credits ?? "")
    .trim()
    .match(/^(?:[x×]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*[x×])(?:\s+credits?)?$/i)
  return match ? "x" + (match[1] ?? match[2]) : undefined
}

function pricing(m) {
  const original = rateOf(m)
  const factor = creditNumber(m.promo_factor)
  const promo = rateOf({ credits: m.promo_credits })
  const rate =
    factor === 0
      ? "x0"
      : (promo ??
        (original && factor !== undefined ? "x" + Number((Number(original.slice(1)) * factor).toFixed(8)) : original))
  const free = factor === 0 || !!(rate && Number(rate.slice(1)) === 0)
  return {
    rate,
    free,
    rateWas: original && rate && Number(original.slice(1)) > Number(rate.slice(1)) ? original : undefined,
  }
}

function badges(m) {
  return [
    m.image_generation && "出图",
    m.video_generation && "视频",
    m.is_default && "默认",
    m.paid_variant_of && "付费变体",
    m.tier,
    (m.tool_call ?? m.supports_tool_call) && "工具",
    (m.modalities?.input?.includes("image") ?? m.supports_images) && "视觉",
    m.only_reasoning && !effortsOf(m).includes("none") && "思考常开",
  ].filter(Boolean)
}

function tagOf(m, row) {
  return [
    row?.degrading ? "降级" : row?.state === "locked" ? "受限" : row?.state === "partial" ? "紧张" : "",
    m.promo_label,
    ...badges(m),
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 16)
}

function cardOf(m) {
  const levels = effortsOf(m)
  const upstream = m.default_effort || m.reasoning_default_effort
  return {
    id: m.id,
    ...pricing(m),
    promo: m.promo_label,
    badges: badges(m),
    levels,
    gateway: m.gateway_effort || m.reasoning_effort || upstream,
    default: upstream,
    hidden: m.hidden,
    context: m.context_length ?? m.limit?.context,
    output: m.max_output_tokens ?? m.limit?.output,
  }
}

function capabilityModalities(values, fallback) {
  const selected = Array.isArray(values) && values.length ? values : fallback
  return Object.fromEntries(MODALITIES.map((name) => [name, selected.includes(name)]))
}

function positiveNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function modelOf(provider, model, auth, row) {
  const id = model.id
  const base = provider.models?.[id] ?? {}
  const baseInput = MODALITIES.filter((name) => base.capabilities?.input?.[name])
  const baseOutput = MODALITIES.filter((name) => base.capabilities?.output?.[name])
  const input = Array.isArray(model.modalities?.input)
    ? model.modalities.input
    : model.supports_images
      ? ["text", "image"]
      : model.supports_images === false
        ? ["text"]
        : baseInput.length
          ? baseInput
          : ["text"]
  const output = Array.isArray(model.modalities?.output)
    ? model.modalities.output
    : baseOutput.length
      ? baseOutput
      : ["text"]
  const efforts = effortsOf(model)
  const limit = { ...base.limit }
  const context = positiveNumber(model.limit?.context ?? model.context_length)
  const outputLimit = positiveNumber(model.limit?.output ?? model.max_output_tokens)
  if (context) limit.context = context
  if (outputLimit) limit.output = outputLimit

  return {
    ...base,
    id,
    providerID: PROVIDER,
    name: typeof model.name === "string" && model.name.trim() ? model.name : (base.name ?? id),
    api: { id, url: normalizeBaseURL(baseURLOf(auth)), npm: CHAT },
    ...(Object.keys(limit).length ? { limit } : {}),
    capabilities: {
      ...base.capabilities,
      reasoning: (model.reasoning ?? model.supports_reasoning) === true || efforts.length > 0,
      attachment: input.some((name) => name !== "text"),
      toolcall: (model.tool_call ?? model.supports_tool_call) === true,
      input: capabilityModalities(model.modalities?.input, input),
      output: capabilityModalities(model.modalities?.output, output),
    },
    variants: efforts.length ? Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }])) : {},
    options: base.options ?? {},
    headers: base.headers ?? {},
    status: "active",
    ...pricing(model),
    tag: tagOf(model, row),
  }
}

function numberText(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value)
}

function creditNumber(value) {
  if (value == null || typeof value === "boolean" || String(value).trim() === "") return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

const DAY = 86400000
const REALMS = [
  ["cn", "CN"],
  ["global", "Global"],
]
const PRIORITY = "expiring-free"
const EXPIRY_TTL = 180000
const expiryClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})

function accountExpiry(account, now) {
  const buckets = Array.isArray(account.credits_expiry_buckets)
    ? account.credits_expiry_buckets
    : [{ expires_at: account.credits_earliest_expiry, remain: account.credits_earliest_remaining }]
  let first
  for (const bucket of buckets) {
    const stamp = bucket?.expires_at
    if (typeof stamp !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(stamp)) continue
    const at = Date.parse(stamp)
    const amount = creditNumber(bucket.remain)
    if (!(at > now && amount > 0) || (first && at > first.at)) continue
    if (!first || at < first.at) first = { at, amount: 0, estimated: false }
    first.amount = Math.min(Number(account.credits), first.amount + amount)
    first.estimated ||= !!bucket.estimated
  }
  return first
}

function expiriesOf(status, now, cache) {
  const accounts = status?.accounts
  const active = new Set()
  const expiries = new Map()
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const balance = creditNumber(account?.credits)
    if (!(balance > 0) || account.disabled || !REALMS.some(([realm]) => realm === account.realm)) continue
    const available = creditNumber(status.credits?.by_realm?.[account.realm]?.available)
    if (!(available > 0)) continue
    const key = account.uid && `${account.realm}:${account.uid}`
    const eligible = !account.paused && !account.cooling && !account.reserve_blocked && !account.daily_credit_capped
    let entry = accountExpiry(account, now)
    if (key && cache && eligible) {
      const prior = cache.get(key)
      const missing =
        account.credits_expiry_buckets == null &&
        account.credits_earliest_expiry == null &&
        account.credits_earliest_remaining == null &&
        creditNumber(account.credits_expiring) !== 0
      if (entry && !entry.estimated) {
        cache.set(key, { balance, available, entry, until: Math.min(entry.at, now + EXPIRY_TTL) })
      } else if (missing && prior?.balance === balance && prior.available === available && now < prior.until) {
        entry = { ...prior.entry, cached: true }
      }
      if (entry && !entry.estimated) active.add(key)
    }
    if (!entry) continue
    const routable = eligible && !entry.estimated
    const first = expiries.get(account.realm)
    if (!first || (routable && !first.routable) || (routable === first.routable && entry.at < first.at)) {
      expiries.set(account.realm, { ...entry, routable })
    } else if (routable === first.routable && entry.at === first.at) {
      first.amount += entry.amount
      first.cached ||= entry.cached
      first.estimated ||= entry.estimated
    }
  }
  if (cache) for (const key of cache.keys()) if (!active.has(key)) cache.delete(key)
  return expiries
}

function balanceText(available, quota, unit = "credits") {
  return numberText(available) + (quota !== undefined ? " / " + numberText(quota) : "") + " " + unit
}

function freeWindows(ids, byID, label) {
  const windows = []
  const fallback = []
  for (const id of ids) {
    const row = byID.get(id)
    const max = creditNumber(row?.max)
    const tokens = creditNumber(row?.tokens)
    if (!(max > 0 && tokens !== undefined && tokens < max) || row.degrading || row.state === "locked") {
      fallback.push(id)
      continue
    }
    const scale = max >= 1e6 && max - tokens >= 1e4 ? 1e6 : 1
    const left = (max - tokens) / scale
    const symbol = scale === 1 ? "tokens" : "M tokens"
    windows.push({
      name: id,
      family: id,
      models: [id],
      free: true,
      balance: left,
      balanceText: (row.inferred ? "免积分 · 推算" : "免积分") + " · " + balanceText(left, max / scale, symbol),
      unit: (scale === 1 ? "tokens" : "MTok") + " · 免费" + (row.inferred ? "（估）" : ""),
      amount: tokens / scale,
      limit: max / scale,
      outlasts: max / scale,
    })
  }
  if (fallback.length) {
    windows.push({
      name: label + " 免积分目录",
      family: label + " 免积分目录",
      models: fallback,
      free: true,
      balance: ids.length,
      balanceText: ids.length + " 个 · 余量未确认",
      unit: "个 " + label + " 免费模型",
      limit: ids.length,
      outlasts: ids.length,
    })
  }
  return windows
}

function usageOf(status, { now = Date.now(), freePriority = false, cache, models = [], rows = [] } = {}) {
  const total = creditNumber(status?.total)
  const healthy = creditNumber(status?.healthy)
  const available = creditNumber(status?.credits?.available)
  const quota = creditNumber(status?.credits?.quota)
  const plan =
    total !== undefined && healthy !== undefined ? `WorkBuddy 账号池 · ${healthy}/${total} 健康` : "WorkBuddy 账号池"
  const windows = []
  const expiries = expiriesOf(status, now, cache)
  const rates = new Map(models.filter(chatModel).map((model) => [model.id, pricing(model).free]))
  const freeModels = [...rates.keys()].filter((id) => rates.get(id))
  const byID = new Map(rows.map((row) => [row.id, row]))
  const unmetered = []
  const details = []
  const realms = REALMS.map(([realm, label]) => {
    const row = status?.credits?.by_realm?.[realm]
    const balance = creditNumber(row?.available)
    const expiry = balance > 0 ? expiries.get(realm) : undefined
    return { realm, label, balance, quota: creditNumber(row?.quota), expiry }
  }).filter((r) => r.balance !== undefined)
  // Older servers only expose a pool balance. Avoid counting the same
  // credits twice when both regional wallets can be used for routing.
  const scoped =
    Array.isArray(status?.accounts) &&
    realms.length > 0 &&
    (realms.length === REALMS.length || available === undefined || realms[0].balance === available)
  const usage = { plan, windows }
  if (available !== undefined && scoped) {
    usage.balance = "全池 " + balanceText(available, quota, "积分")
  } else if (available !== undefined) {
    const text = balanceText(available, quota)
    windows.push({
      name: "账号池积分",
      balance: available,
      balanceText: text,
      unit: "credits",
    })
  }
  for (const { realm, label, balance, quota, expiry } of realms) {
    const name = label + " 积分"
    const metered = quota > 0 && quota >= balance
    const text = balanceText(balance, metered ? quota : undefined)
    if (!scoped && !expiry) {
      windows.push({ name, display: text, aside: true })
      continue
    }
    const excluded = freeModels.filter((id) => id.startsWith(realm + ":"))
    const scope = { model: realm + ":", ...(excluded.length ? { notModels: excluded } : {}) }
    unmetered.push(...freeWindows(excluded, byID, label))
    const wallet = { name, ...scope, unit: "credits" }
    windows.push(wallet)
    if (!metered) Object.assign(wallet, { balance, balanceText: text })
    if (balance > 0 || metered) {
      wallet.limit = Math.max(balance, quota ?? 0)
      wallet.amount = wallet.limit - balance
      wallet.used = (100 * wallet.amount) / wallet.limit
      wallet.outlasts = balance
    }
    if (!expiry) continue
    const amount = Math.min(balance, expiry.amount)
    if (!expiry.routable) {
      const reason = expiry.estimated ? "推算" : "暂不可调度"
      details.push({
        name: name + "到期",
        ...scope,
        aside: true,
        display: `${numberText(amount)} 分 · ${expiryClock.format(expiry.at)} 北京时间（${reason}）`,
      })
      continue
    }
    wallet.runsOutAt = new Date(expiry.at).toISOString()
    wallet.runsOut = amount
    wallet.outlasts = balance - amount
    if (metered) {
      const time = expiryClock.format(expiry.at).slice(5)
      details.push({
        name: label + " 临期（北京时间）",
        ...scope,
        aside: true,
        display: `${numberText(amount)} 分 · ${time} 到期${expiry.cached ? "（缓存）" : ""} · 其余 ${numberText(wallet.outlasts)} 分`,
      })
    } else if (expiry.cached) wallet.balanceText += " · 到期数据来自缓存"
    // /status doesn't say whether a pack was purchased or granted.
    if (freePriority && expiry.at - now <= DAY) wallet.free = true
  }
  windows.push(...details, ...unmetered)
  return usage
}

function signInError(error) {
  if (/UnexpectedRedirect|unexpected redirect/i.test(error?.message ?? "")) {
    return "网关返回了重定向。请核对 wb2api 的协议和端口（默认 7863），直接填写最终地址。"
  }
  return error?.message ?? String(error)
}

export const Wb2ApiAuthPlugin = async (_input, { fetcher = globalThis.fetch } = {}) => {
  const states = new Map()
  const mg = _input?.magpie
  function pool(auth, getAuth) {
    const id = mg?.account?.(PROVIDER) || normalizeBaseURL(baseURLOf(auth))
    const prior = states.get(id)?.auth
    if (prior && (prior.key !== auth.key || baseURLOf(prior) !== baseURLOf(auth))) states.delete(id)
    if (!states.has(id)) states.set(id, { caps: {}, lanes: {}, id, expiryCache: new Map() })
    const state = states.get(id)
    if (getAuth) state.getAuth = getAuth
    state.auth = auth
    return state
  }

  async function sync(state, force = false, panel = false, knownStatus) {
    if (state.pending) await state.pending
    if (!force && Date.now() - (state.time || 0) < 60000 && (!panel || Date.now() - (state.panelTime || 0) < 60000))
      return
    const get = (path) => readJSON(fetcher, state.auth, path, { root: true, timeout: 4500 }).catch(() => null)
    state.pending = (async () => {
      const [status, limits, details, catalog] = await Promise.all([
        knownStatus ?? get("/status"),
        get("/panel/api/model_limits"),
        panel ? get("/panel/api/models") : null,
        knownStatus && Date.now() - (state.modelsTime ?? 0) >= 60000 ? get("/v1/models") : null,
      ])
      state.time = Date.now()
      if (Array.isArray(catalog?.data)) {
        state.models = catalog.data.filter(chatModel)
        state.modelsTime = state.time
      }
      state.warnings = []
      if (Array.isArray(status?.accounts)) {
        state.breakdown = {}
        state.caps = capacity(status, state.breakdown)
        state.busy = Object.fromEntries(
          REALMS.map(([realm]) => [
            realm,
            status.accounts.filter((a) => a.realm === realm).reduce((n, a) => n + (a.in_flight || 0), 0),
          ]),
        )
      } else state.warnings.push("账号状态不可用")
      const rows = limitRows(limits)
      if (rows) state.rows = rows
      else state.warnings.push(state.rows ? "限流同步失败，保留上次数据" : "限流数据不可用")
      if (panel) {
        state.panelTime = Date.now()
        if (Array.isArray(details?.models)) state.details = details.models.filter((m) => typeof m?.id === "string")
        else state.warnings.push(state.details ? "目录同步失败，保留上次数据" : "面板目录不可用")
      }
      const models = (panel && state.details) || state.models || state.details || []
      const byID = new Map(state.rows?.map((row) => [row.id, row]))
      const tags = {},
        loads = {}
      for (const m of models) {
        const realm = m.id.split(":")[0]
        const row = byID.get(m.id)
        tags[m.id] = tagOf(m, row)
        if (state.caps[realm])
          loads[m.id] = row?.state === "locked" ? 100 : Math.round((100 * state.busy[realm]) / state.caps[realm])
      }
      mg?.tag?.(PROVIDER, tags)
      if (Object.keys(loads).length) mg?.load?.(PROVIDER, loads, mg.account ? { account: state.id } : undefined)
    })()
    try {
      await state.pending
    } finally {
      state.pending = null
    }
  }

  if (mg && _input.directory)
    startPage(_input.directory, async (force) => {
      const pools = []
      for (const state of states.values()) {
        if (state.getAuth) {
          const current = await state.getAuth()
          if (!current?.key || current.key !== state.auth.key) {
            states.delete(state.id)
            continue
          }
        }
        await sync(state, force, true)
        pools.push({
          caps: state.caps,
          breakdown: state.breakdown,
          busy: state.busy,
          time: state.time,
          warnings: state.warnings,
          rows: state.rows ?? [],
          models: (state.details ?? state.models ?? []).map(cardOf),
        })
      }
      return pools
    })

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: CHAT,
        api: DEFAULT_BASE_URL,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      get maxConcurrency() {
        // Magpie applies the same cap to each signed-in gateway.
        const counts = [...states.values()].map((s) => Object.values(s.caps).reduce((a, b) => a + b, 0))
        return counts.length && counts.every(Boolean) ? Math.min(1000, Math.max(...counts)) : undefined
      },
      options: [
        {
          key: PRIORITY,
          label: "24 小时内到期的赠分优先",
          description:
            "仅在确认临期积分都是赠分后开启。按区域标记给免费额度优先分组，可能消耗同区域的其他积分。适用于所有 wb2api 实例。",
          default: false,
        },
      ],
      methods: [
        {
          type: "api",
          label: "wb2api 网关地址和 API key",
          prompts: [
            {
              type: "text",
              key: "baseURL",
              message: "wb2api 地址（根目录或 /v1）",
              placeholder: DEFAULT_BASE_URL,
            },
            { type: "password", key: "apiKey", message: "wb2api API key" },
          ],
          async authorize(inputs) {
            try {
              const baseURL = normalizeBaseURL(inputs?.baseURL)
              const key = String(inputs?.apiKey ?? "")
                .trim()
                .replace(/^Bearer\s+/i, "")
              if (!key) throw new Error("请填写 wb2api API key")
              const models = await listModels(fetcher, { baseURL, key })
              if (!models.some(chatModel)) throw new Error("wb2api 没有返回聊天模型，请先检查账号池和模型目录")
              return { type: "success", key, metadata: { baseURL, email: new URL(baseURL).host } }
            } catch (error) {
              return { type: "failed", error: signInError(error) }
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const options = { baseURL: normalizeBaseURL(baseURLOf(auth)), apiKey: auth.key }
        if (mg) {
          const state = pool(auth, getAuth)
          const send = laneFetch(fetcher, state)
          options.fetch = async (url, init) => {
            if (!state.time) await sync(state)
            else void sync(state).catch(() => {})
            return send(url, init)
          }
        }
        return options
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { error: "请登录 wb2api 网关" }
        let state
        try {
          state = pool(auth, getAuth)
          const status = await readJSON(fetcher, auth, "/status", { root: true })
          const regional = mg && Array.isArray(status?.accounts)
          if (regional) await sync(state, true, false, status)
          const usage = usageOf(status, {
            freePriority: mg?.option?.(PROVIDER, PRIORITY) === true,
            cache: state.expiryCache,
            models: state.models ?? state.details,
            rows: state.rows,
          })
          if (regional) {
            // A projected rolling quota is not a hard reset or an instruction to
            // override the gateway's own fallback chain.
            for (const r of state.rows ?? []) {
              if (!r.degrading && !["partial", "locked"].includes(r.state)) continue
              const label = r.degrading ? "降级中" : r.state === "locked" ? "受限" : "紧张"
              usage.windows.push({
                name: r.id + " · 可用账号",
                models: [r.id],
                aside: true,
                display: label + " · 可用 " + r.available + "/" + r.count,
              })
            }
          }
          return usage
        } catch (error) {
          if (error?.status === 401) state?.expiryCache.clear()
          return { error: signInError(error), signIn: error?.status === 401 ? "expired" : "kept" }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        try {
          const models = await listModels(fetcher, auth)
          const state = pool(auth)
          state.models = models
          state.modelsTime = Date.now()
          await sync(state, true)
          const rows = new Map(state.rows?.map((r) => [r.id, r]))
          return Object.fromEntries(
            models.filter(chatModel).map((model) => [model.id, modelOf(provider, model, auth, rows.get(model.id))]),
          )
        } catch (error) {
          if (error?.status === 401) throw Object.assign(error, { signIn: "expired" })
          throw error
        }
      },
    },
  }
}

export const _internal = {
  CHAT,
  DEFAULT_BASE_URL,
  normalizeBaseURL,
  rootURL,
  baseURLOf,
  chatModel,
  effortsOf,
  rateOf,
  pricing,
  cardOf,
  modelOf,
  usageOf,
}

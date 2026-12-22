import { test, expect } from "bun:test"
import { Wb2ApiAuthPlugin, _internal } from "./index.mjs"
import { callOf, ledger } from "./page-server.mjs"
import { capacity, laneFetch, limitRows } from "./pool.mjs"
import { mkdtemp, rm, appendFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const auth = { type: "api", key: "mock" }
const cn = { realm: "cn", in_flight_max: 3 }
const gl = { realm: "global", in_flight_max: 2 }
const row = {
  realm: "global",
  model: "test",
  routable_accounts: 1,
  limit_state: "locked",
  accounts: [{ uid: "private", routable: true, limited: true }],
  pool: { used_tokens: 100, quota_tokens: 100 },
}
const limits = { ok: true, view: { rows: [row] } }
test("capacity follows pool changes, not idle count; missing ceilings are not zero", () => {
  expect(
    capacity({
      accounts: [
        cn,
        { ...cn, in_flight: 3 },
        gl,
        { ...gl, disabled: true },
        { ...gl, cooling: true },
        { ...gl, paused: true },
      ],
    }),
  ).toEqual({ cn: 6, global: 2 })
  expect(capacity({ accounts: [cn, { realm: "global" }] })).toEqual({ cn: 3 })
})
test("free, discount, unknown and label-only offers stay distinct", () => {
  expect(_internal.pricing({ credits: "x0.11", promo_label: "夜间折扣" })).toMatchObject({ rate: "x0.11", free: false })
  expect(_internal.pricing({ credits: "x2", promo_factor: 0.5, promo_credits: "1x" })).toMatchObject({
    rate: "x1",
    rateWas: "x2",
    free: false,
  })
  expect(_internal.pricing({ credits: "x0.00" }).free).toBe(true)
  expect(_internal.pricing({}).free).toBe(false)
})
test("scoped limits preserve exact IDs, remove account details and skip missing endpoints", () => {
  expect(limitRows(limits)[0]).toMatchObject({ id: "global:test", available: 0, tokens: 100, max: 100 })
  expect(JSON.stringify(limitRows(limits))).not.toContain("private")
  expect(limitRows({ ok: false })).toBeUndefined()
})
test("refresh replaces caps, tags, prices and fixed efforts, without changing auth when panel is unavailable", async () => {
  let round = 0,
    load
  const p = await Wb2ApiAuthPlugin(
    { magpie: { account: () => "wb2api", load: (id, v) => (load = v) } },
    {
      fetcher: async (url) => {
        if (url.endsWith("/models"))
          return Response.json({
            data: [
              {
                id: "global:test",
                supports_images: true,
                supports_tool_call: true,
                supported_reasoning_levels: [{ effort: "high" }],
                only_reasoning: true,
                can_disable_thinking: !round,
                credits: round ? "x0.12" : "x0.00",
              },
            ],
          })
        if (url.endsWith("/status")) return Response.json({ accounts: round ? [cn, gl] : [cn, cn, gl] })
        return round ? new Response("", { status: 401 }) : Response.json(limits)
      },
    },
  )
  const models = await p.provider.models({ models: {} }, { auth })
  expect(p.auth.maxConcurrency).toBe(8)
  expect(models["global:test"].free).toBe(true)
  expect(models["global:test"].tag).toContain("受限")
  expect(load["global:test"]).toBe(100)
  expect(models["global:test"].variants.none).toBeDefined()
  expect((await p.auth.usage(async () => auth)).windows.at(-1)).toMatchObject({ aside: true, models: ["global:test"] })
  round++
  const updated = (await p.provider.models({ models }, { auth }))["global:test"]
  expect(updated.variants.none).toBeUndefined()
  expect(updated.tag).toContain("思考常开")
  expect(updated.free).toBe(false)
  expect(p.auth.maxConcurrency).toBe(5)
})
test("streams share a realm slot, cancel releases it, and queued aborts do not reach the gateway", async () => {
  const calls = []
  const send = laneFetch(
    async (_, opts) => {
      calls.push(JSON.parse(opts.body).model)
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]))
          },
        }),
      )
    },
    { caps: { global: 1, cn: 1 }, lanes: {} },
  )
  const ask = (model, signal) => send("", { body: JSON.stringify({ model }), signal })
  const first = await ask("global:a")
  const wait = ask("global:b")
  const ctl = new AbortController()
  const aborted = ask("global:c", ctl.signal)
  ctl.abort()
  await expect(aborted).rejects.toThrow()
  const other = await ask("cn:a")
  expect(calls).toEqual(["global:a", "cn:a"])
  await first.body.cancel()
  const last = await wait
  expect(calls).toEqual(["global:a", "cn:a", "global:b"])
  await other.body.cancel()
  await last.body.cancel()
})
test("per-request credits include zero, omit unrelated providers and private fields, and follow log rotation", async () => {
  const r = { provider: "wb2api", model: "global:test", t: new Date().toISOString(), archive: "private", credits: 0 }
  expect(callOf({ ...r, provider: "other" })).toBeUndefined()
  expect(callOf({ ...r, credits: undefined }).credits).toBeNull()
  expect(JSON.stringify(callOf(r))).not.toContain("private")
  const dir = await mkdtemp(join(tmpdir(), "wb-test-"))
  try {
    const file = join(dir, "log"),
      read = ledger(file)
    await writeFile(file, JSON.stringify(r))
    expect(await read()).toHaveLength(0)
    await appendFile(file, "\n")
    expect((await read())[0].credits).toBe(0)
    await appendFile(file, JSON.stringify({ ...r, credits: 0.17 }) + "\n")
    expect(await read()).toHaveLength(2)
    await writeFile(file, "")
    expect(await read()).toHaveLength(0)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test("fixed gateway levels and credit labels match the panel", () => {
  const m = _internal.cardOf({ id: "global:fixed", default_effort: "high", credits: "x1.33 credits" })
  expect(m).toMatchObject({ gateway: "high", default: "high", rate: "x1.33", levels: [] })
  const breakdown = {}
  expect(capacity({ accounts: [cn, cn, gl] }, breakdown)).toEqual({ cn: 6, global: 2 })
  expect(breakdown).toEqual({ cn: [3, 3], global: [2] })
})

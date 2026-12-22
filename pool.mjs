// Capacity is a ceiling, not the number of idle slots at sampling time.
export function capacity(status, breakdown = {}) {
  const caps = {}
  for (const realm of ["cn", "global"]) {
    const rows =
      status?.accounts?.filter(
        (a) =>
          a?.realm === realm && !a.disabled && !a.paused && !a.cooling && !a.reserve_blocked && !a.daily_credit_capped,
      ) ?? []
    if (!rows.length || rows.some((a) => !Number.isSafeInteger(a.in_flight_max) || a.in_flight_max <= 0)) continue
    breakdown[realm] = rows.map((a) => a.in_flight_max)
    caps[realm] = rows.reduce((n, a) => n + a.in_flight_max, 0)
  }
  return caps
}

export function limitRows(data) {
  if (data?.ok === false || !Array.isArray(data?.view?.rows)) return
  return data.view.rows
    .filter((r) => ["cn", "global"].includes(r?.realm) && r.model)
    .map((r) => {
      const accounts = r.accounts?.filter((a) => a.routable)
      const count = r.routable_accounts ?? accounts?.length
      return {
        id: r.realm + ":" + r.model,
        state: r.limit_state,
        source: r.source,
        rate: r.has_rate ? r.rate_value : null,
        span: r.window_sec,
        count,
        available: accounts?.filter((a) => !a.limited).length ?? Math.max(0, count - r.limited_accounts),
        tokens: r.pool?.used_tokens,
        max: r.pool?.quota_tokens,
        single: r.quota?.token_per_account,
        credits: r.pool?.used_credits,
        budget: r.pool?.quota_credits,
        inferred: r.quota?.inferred,
        earliest: r.quota_reset_at,
        degrading: r.degrading,
        fallback: r.chain?.map((x) => (typeof x === "string" ? x : x.model)).filter(Boolean),
        order: r.limit_order,
        hit: r.on_hit,
      }
    })
}

// Count the entire response, including streamed chunks. One lane per realm
// per gateway account, shared by all aliases and groups within the host.
export function laneFetch(fetcher, state) {
  return async (url, init = {}) => {
    let realm
    try {
      realm = JSON.parse(init.body).model.split(":")[0]
    } catch {}
    const cap = state.caps?.[realm]
    if (!["cn", "global"].includes(realm) || !cap) return fetcher(url, init)
    const lane = (state.lanes[realm] ??= { active: 0, queue: [] })
    const signal = init.signal
    signal?.throwIfAborted()
    const drain = () => {
      while (lane.queue.length && lane.active < (state.caps[realm] || Infinity)) {
        lane.active++
        lane.queue.shift()()
      }
    }
    await new Promise((resolve, reject) => {
      const cancel = () => {
        lane.queue.splice(lane.queue.indexOf(start), 1)
        reject(signal.reason)
      }
      const start = () => {
        signal?.removeEventListener("abort", cancel)
        resolve()
      }
      signal?.addEventListener("abort", cancel, { once: true })
      lane.queue.push(start)
      drain()
    })
    let released = false
    function release() {
      if (released) return
      released = true
      signal?.removeEventListener("abort", release)
      lane.active--
      drain()
    }
    try {
      signal?.throwIfAborted()
      const response = await fetcher(url, init)
      if (!response.body) {
        release()
        return response
      }
      const reader = response.body.getReader()
      signal?.addEventListener("abort", release, { once: true })
      if (signal?.aborted) release()
      return new Response(
        new ReadableStream({
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (done) {
                release()
                controller.close()
              } else controller.enqueue(value)
            } catch (e) {
              release()
              controller.error(e)
            }
          },
          cancel(reason) {
            release()
            return reader.cancel(reason)
          },
        }),
        { status: response.status, headers: response.headers, statusText: response.statusText },
      )
    } catch (e) {
      release()
      throw e
    }
  }
}

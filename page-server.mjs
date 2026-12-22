import { readFile, open } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

export function callOf(r) {
  if (r?.provider !== "wb2api" || typeof r.model !== "string" || !Number.isFinite(Date.parse(r.t))) return
  const number = (n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null)
  return {
    id: r.model,
    t: Date.parse(r.t),
    status: number(r.status),
    ms: number(r.ms),
    input: number(r.in),
    output: number(r.out),
    credits: number(r.credits),
  }
}

// Parse just the tail on first use, then only the bytes appended. Keep
// incomplete writes out of the ledger until the terminating newline.
export function ledger(file) {
  let inode,
    offset = 0,
    calls = [],
    pending
  async function update() {
    const fd = await open(file, "r")
    try {
      const { ino, size } = await fd.stat()
      const start = Math.max(0, size - 32 * 1024 * 1024)
      if (inode !== ino || size < offset || offset < start) {
        calls = []
        offset = start
        inode = ino
      }
      if (size === offset) return calls
      const buf = Buffer.alloc(size - offset)
      const { bytesRead } = await fd.read(buf, 0, buf.length, offset)
      const end = buf.subarray(0, bytesRead).lastIndexOf(10) + 1
      offset += end
      for (const line of buf.toString("utf8", 0, end).split("\n")) {
        if (!line.includes('"wb2api"')) continue
        try {
          const call = callOf(JSON.parse(line))
          if (call) calls.push(call)
        } catch {}
      }
      calls = calls.sort((a, b) => b.t - a.t).slice(0, 5000)
      return calls
    } finally {
      await fd.close()
    }
  }
  return () =>
    (pending ??= update().finally(() => {
      pending = undefined
    }))
}

export function startPage(directory, snapshot, port = 17864) {
  if (!globalThis.Bun?.serve) return
  const read = ledger(join(directory, "usage.jsonl"))
  const addr = "127.0.0.1:" + port
  const token = randomUUID()
  const base = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" }
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      reusePort: false,
      async fetch(req) {
        const u = new URL(req.url)
        const origin = req.headers.get("origin")
        if (req.method !== "GET" || req.headers.get("host") !== addr || (origin && origin !== "null"))
          return new Response(null, { status: 403 })
        if (u.pathname === "/") {
          const html = await readFile(new URL("./page/view.html", import.meta.url), "utf8")
          return new Response(html.replaceAll("__NONCE__", token), {
            headers: {
              ...base,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" +
                token +
                "'; connect-src 'self' http://" +
                addr +
                "; base-uri 'none'; form-action 'none'",
            },
          })
        }
        if (u.pathname !== "/data/" + token) return new Response(null, { status: 404 })
        const headers = { ...base, "access-control-allow-origin": "null" }
        try {
          const [calls, pools] = await Promise.all([
            read().catch((e) => {
              if (e.code === "ENOENT") return []
              throw e
            }),
            snapshot(u.searchParams.has("refresh")),
          ])
          return Response.json({ calls, pools }, { headers })
        } catch {
          return Response.json({ error: "暂时无法读取用量或网关状态" }, { headers, status: 503 })
        }
      },
    })
    server.unref()
    return server
  } catch (error) {
    // A short-lived CLI host or a retiring host may still own the port.
    if (error.code === "EADDRINUSE") setTimeout(() => startPage(directory, snapshot, port), 1500).unref()
    else console.warn("WB 积分页面未能监听本机端口", port, error.code)
  }
}

// SPDX-License-Identifier: GPL-3.0-only
import { getCache, ipAddress } from "@vercel/functions"
import { createHash } from "node:crypto"

// Short-lived rendezvous only. The capability in the URL fragment and the
// plaintext descriptions stay on the paired devices. A room can never authorize input.
const db = getCache({ namespace: "pd2" })
const reply = (value: object, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } })
type Room = { expire: number; owner: string; turn: boolean }
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const isToken = (t: unknown) => typeof t === "string" && /^[0-9a-f]{64}$/.test(t)
// Authorize the metered service separately from opening a free pairing room.
// Only hashes are registered. Optional Unix deadlines limit temporary lab access.
function allowedHost(req: Request) {
  const access = req.headers.get("x-pocketdive-host")
  if (!access || !isToken(access)) return false
  const id = hash(access)
  return (process.env.TURN_HOST_HASHES || "").split(",").some((entry) => {
    const [registered, deadline] = entry.trim().split(":")
    return registered === id && (deadline === undefined || Number(deadline) > Date.now() / 1000)
  })
}

const limits = new Map<string, number>()
let minute = -1
function limited(req: Request, key: string, max: number) {
  const now = Math.floor(Date.now() / 60000)
  if (minute !== now) {
    limits.clear()
    minute = now
  }
  const k = key + (ipAddress(req) || "dev")
  const count = (limits.get(k) || 0) + 1
  limits.set(k, count)
  return count > max
}
export default {
  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return reply({}, 405)
    if (
      req.headers.get("origin") !== new URL(req.url).origin ||
      req.headers.get("content-type") !== "application/json"
    )
      return reply({}, 403)
    if (Number(req.headers.get("content-length")) > 48000 || limited(req, "all", 540)) return reply({}, 429)
    const raw = await req.text()
    if (raw.length > 48000) return reply({}, 413)
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return reply({}, 400)
    }
    if (!isToken(body?.id)) return reply({}, 400)
    const { id, action, slot, box, owner } = body
    const key = (name: string) => id + "-" + name
    // A disconnected Mac checks for a sealed, one-use room key. These
    // short-lived messages cannot create rooms or issue TURN credentials.
    // Keep Close separate so even a late wake request cannot overwrite it.
    if (action === "resume") {
      if (!slot && !box) {
        const [wake, closed] = await Promise.all([db.get(key("wake")), db.get(key("close"))])
        return reply({ box: wake || null, closed: closed || null })
      }
      if (
        (slot !== "wake" && slot !== "close") ||
        typeof box !== "string" ||
        !/^[a-zA-Z0-9+/=]{40,128}$/.test(box)
      )
        return reply({}, 400)
      if (limited(req, "resume", 36)) return reply({}, 429)
      await db.set(key(slot), box, { ttl: slot === "wake" ? 60 : 300, name: "rejoin" })
      return reply({ ok: true })
    }
    const room = (await db.get(key("room"))) as Room | null
    if (action === "create") {
      if (!isToken(owner) || room) return reply({}, 409)
      if (limited(req, "open", 24)) return reply({}, 429)
      const turn = !!(process.env.TURN_KEY_ID && process.env.TURN_KEY_API_TOKEN && allowedHost(req))
      await db.set(
        key("room"),
        { expire: Date.now() + 300000, owner: hash(owner), turn },
        { ttl: 300, name: "invite" },
      )
      return reply({ ok: true, turn })
    }
    if (!room || Date.now() >= room.expire) return reply({}, 410)
    if (action === "end") {
      if (!isToken(owner) || room.owner !== hash(owner)) return reply({}, 403)
      await Promise.all(["room", "hello", "offer", "answer", "turn"].map((slot) => db.delete(key(slot))))
      return reply({ ok: true })
    }
    if (action === "turn") {
      const keyId = process.env.TURN_KEY_ID,
        secret = process.env.TURN_KEY_API_TOKEN
      if (
        !room.turn ||
        !allowedHost(req) ||
        !keyId ||
        !secret ||
        !isToken(owner) ||
        room.owner !== hash(owner)
      )
        return reply({}, 403)
      // Separate a briefly invisible hello from a consumed room or a real
      // quota limit. Only count attempts that can reach the TURN provider.
      if (!(await db.get(key("hello")))) return reply({}, 503)
      if (await db.get(key("turn"))) return reply({}, 409)
      if (limited(req, "turn", 10)) return reply({}, 429)
      await db.set(key("turn"), true, { ttl: 300, name: "turn" })
      // Ephemeral TURN username/password only. The service token never leaves this function.
      const endpoint =
        "https://rtc.live.cloudflare.com/v1/turn/keys/" +
        encodeURIComponent(keyId) +
        "/credentials/generate-ice-servers"
      for (let attempt = 0; attempt < 2; ++attempt) {
        try {
          const result = await fetch(endpoint, {
            method: "POST",
            headers: {
              Authorization: "Bearer " + secret,
              "User-Agent": "Pocketdive/0.4",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: 7200 }),
            signal: AbortSignal.timeout(3250),
          })
          if (result.ok) {
            const { iceServers } = await result.json()
            if (Array.isArray(iceServers) && iceServers.some((s) => s.credential))
              return reply({ iceServers })
          }
          if (result.status >= 400 && result.status < 500 && result.status !== 429) break
        } catch {
          // Do not log headers or credential responses. A direct path can still work.
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1050))
      }
      return reply({}, 502)
    }
    if (slot !== "hello" && slot !== "offer" && slot !== "answer") return reply({}, 400)
    const field = slot as "hello" | "offer" | "answer"
    // Each phase has one writer. Never overwrite another phase with a stale copy
    // of the whole room when the edge hands successive requests to different instances.
    const existing = await db.get(key(field))
    if (action === "read") return reply({ box: existing || null })
    if (action !== "send" || typeof box !== "string" || !/^[a-zA-Z0-9+/=]{40,46000}$/.test(box))
      return reply({}, 400)
    if (field === "hello" && box.length > 320) return reply({}, 400)
    if (field === "offer" && (!isToken(owner) || room.owner !== hash(owner))) return reply({}, 403)
    if (existing) return existing === box ? reply({ ok: true }) : reply({}, 409)
    await db.set(key(field), box, {
      ttl: Math.max(1, Math.ceil((room.expire - Date.now()) / 1000)),
      name: "invite",
    })
    return reply({ ok: true })
  },
}

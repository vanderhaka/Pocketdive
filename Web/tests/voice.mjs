// SPDX-License-Identifier: GPL-3.0-only
import { randomBytes, createHmac } from "node:crypto"
import { once } from "node:events"
import { setTimeout as wait } from "node:timers/promises"
import { WebSocket } from "ws"
import assert from "node:assert/strict"
import { startDemo } from "./host.mjs"
const origin = "https://pocketdive-jvh.vercel.app"
const endpoint = "ws://127.0.0.1:49877/voice"
const code = "123456"
const signature = (key, role) =>
  createHmac("sha256", Buffer.from(key, "hex"))
    .update("pocketdive-voice-v1/" + role + "/" + code)
    .digest("base64")
const key = () => randomBytes(32).toString("hex")
async function connect(secret, source = origin) {
  const ws = new WebSocket(endpoint, { origin: source, handshakeTimeout: 2000 })
  await once(ws, "open")
  ws.send(JSON.stringify({ code, proof: signature(secret, "browser") }))
  return ws
}
const timer = setTimeout(() => {
  console.error("Voice test timeout")
  process.exit(1)
}, 45000)
for (const mode of ["allow", "deny", "stall", "bad-frame", "parent-exit"]) {
  const secret = key()
  const host = await startDemo(secret)
  try {
    if (mode === "allow") {
      await assert.rejects(connect(secret, "https://example.org"), /403/)
      const bad = await connect(key())
      await once(bad, "close")
      assert(!host.events.includes("confirm"))
    }
    const ws = await connect(secret)
    const close = once(ws, "close")
    const [message] = await once(ws, "message")
    const confirm = JSON.parse(message.toString())
    assert.equal(confirm.stage, "confirm")
    assert(confirm.proof === signature(secret, "mac"))
    assert(!host.events.includes("voice 1"))
    if (mode === "deny") {
      host.approve("000000")
      await close
      assert(!host.events.includes("session browser"))
    } else {
      const reply = once(ws, "message")
      host.approve(code)
      assert.equal(JSON.parse((await reply)[0].toString()).stage, "ready")
      await assert.rejects(connect(secret))
      if (mode === "allow") {
        // No JS heartbeats for longer than the socket's 16-second read
        // deadline. Only WebSocket control pongs keep this idle tab alive.
        let pings = 0
        ws.on("ping", () => pings++)
        await wait(17500)
        assert(pings >= 3 && ws.readyState === WebSocket.OPEN)
        assert(!host.events.includes("voice 1"))
        console.log("PASS authenticated voice stayed idle through throttled browser timers")
      }
      const frame = Buffer.alloc(960)
      frame.writeInt16LE(-17121, 0)
      ws.send(frame)
      await host.until((e) => e.includes("peak 17121"))
      if (mode === "allow") {
        ws.send("mute")
        await host.until((e) => e.includes("voice 0"))
        ws.send(JSON.stringify({ op: "click" }))
      } else if (mode === "bad-frame") ws.send(Buffer.alloc(958))
      else if (mode === "parent-exit") host.child.stdin.end()
      await close
      if (mode !== "parent-exit") await host.until((e) => e.includes("voice 0"))
    }
    await wait(60)
    await assert.rejects(connect(secret))
    console.log("PASS synthetic voice", mode)
  } finally {
    host.child.kill()
  }
}
clearTimeout(timer)

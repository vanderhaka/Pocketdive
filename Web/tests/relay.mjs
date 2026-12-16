// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"

// Run the real handler against the local cache with a synthetic provider.
const token = () => randomBytes(32).toString("hex")
const access = token()
process.env.RUNTIME_CACHE_DISABLE_BUILD_CACHE = "true"
process.env.TURN_HOST_HASHES = createHash("sha256").update(access).digest("hex")
process.env.TURN_KEY_ID = "test"
process.env.TURN_KEY_API_TOKEN = "test"
const { default: api } = await import("../api/pair.ts")
const now = Date.now()
Date.now = () => now
let issued = 0
globalThis.fetch = async () => {
  issued++
  return Response.json({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478"], credential: "test" }] })
}
const origin = "https://pair.invalid"
for (let i = 0; i <= 10; i++) {
  const id = token()
  const owner = token()
  const call = (action, data = {}) =>
    api.fetch(
      new Request(origin + "/api/pair", {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-pocketdive-host": access },
        body: JSON.stringify({ id, owner, action, ...data }),
      }),
    )
  assert.equal((await (await call("create")).json()).turn, true)
  // No visible hello yet. A retry must not spend an issuance or its quota.
  assert.equal((await call("turn")).status, 503)
  assert.equal((await call("turn")).status, 503)
  assert.equal(issued, i)
  assert.equal((await call("send", { slot: "hello", box: token() })).status, 200)
  if (i === 10) {
    assert.equal((await call("turn")).status, 429)
    assert.equal(issued, 10)
    break
  }
  assert.equal((await call("turn")).status, 200)
  assert.equal((await call("turn")).status, 409)
  assert.equal(issued, i + 1)
}
console.log("PASS delayed phone messages, single-use relay requests and the issuance limit")

// SPDX-License-Identifier: GPL-3.0-only
import QRCode from "qrcode"

const enc = new TextEncoder()
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const hex = (bytes: Uint8Array) => Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("")
const bytesFrom = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (x) => x.charCodeAt(0))
export const token = () => hex(crypto.getRandomValues(new Uint8Array(32)))
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
type Field = "hello" | "offer" | "answer"
type Description = { sdp: string; type: "offer" | "answer" }

async function complete(pc: RTCPeerConnection, desc: RTCSessionDescriptionInit) {
  await pc.setLocalDescription(desc)
  if (pc.iceGatheringState !== "complete")
    await new Promise<void>((resolve) => {
      let grace: ReturnType<typeof setTimeout> | undefined
      let direct = pc.getConfiguration().iceTransportPolicy === "relay"
      let relay = false
      const done = () => {
        clearTimeout(timer)
        clearTimeout(grace)
        pc.removeEventListener("icegatheringstatechange", changed)
        pc.removeEventListener("icecandidate", found)
        resolve()
      }
      const changed = () => {
        if (pc.iceGatheringState === "complete") done()
      }
      // Like the Mac, leave time for slower interfaces once both routes
      // exist. A missing relay or public direct path keeps the full wait.
      const found = ({ candidate }: RTCPeerConnectionIceEvent) => {
        if (candidate?.type === "srflx") direct = true
        if (candidate?.type === "relay") relay = true
        if (direct && relay && grace === undefined) grace = setTimeout(done, 800)
      }
      const timer = setTimeout(done, 5000)
      pc.addEventListener("icegatheringstatechange", changed)
      pc.addEventListener("icecandidate", found)
      changed()
    })
  if (!pc.localDescription) throw Error("The connection was closed.")
  return pc.localDescription.toJSON() as Description
}

// Derive a comparison code from the actual DTLS identities on this connection.
// Each peer verifies the other's SDP fingerprint during the WebRTC handshake.
async function compare(a: Description, b: Description) {
  const fingerprints = [a, b].map((d) => {
    const values = d.sdp
      .split(/\r?\n/)
      .filter((line) => /^a=fingerprint:sha-256 /i.test(line))
      .map((line) => line.slice("a=fingerprint:sha-256 ".length).toUpperCase())
    if (
      !values.length ||
      !values.every((value) => value === values[0] && /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(value))
    )
      throw Error("Could not verify this connection.")
    return values[0]
  })
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(fingerprints.join("/")))
  return String(new DataView(hash).getUint32(0) % 1000000).padStart(6, "0")
}
export const newSecret = () =>
  base64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .slice(0, 43)
export const isSecret = (key: unknown): key is string =>
  typeof key === "string" && /^[a-zA-Z0-9_-]{43}$/.test(key)
type Slot = Field | "wake" | "close"

class Envelope {
  protected id = ""
  private key!: CryptoKey
  protected async setup(secret: string) {
    if (!isSecret(secret)) throw Error("Incomplete link. Scan the QR code again.")
    const raw = bytesFrom(secret)
    this.id = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)))
    this.key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
  }

  protected async seal(field: Slot, value: unknown) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(field) },
      this.key,
      enc.encode(JSON.stringify(value)),
    )
    return base64(new Uint8Array([...iv, ...new Uint8Array(cipher)]))
  }
  protected async unseal(field: Slot, box: string) {
    const data = bytesFrom(box)
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: data.slice(0, 12), additionalData: enc.encode(field) },
      this.key,
      data.slice(12),
    )
    return JSON.parse(new TextDecoder().decode(plain))
  }
}

// Only peers that already completed an approved connection know this key.
// A failed attempt cannot consume the grant. Each attempt has its own
// AES key, nonce, SDP exchange, expiry and (on enrolled Macs) TURN request.
export class Recovery extends Envelope {
  // A new reconnect loop can still see the wake that opened the last room.
  lastAttempt = ""
  private initialized: Promise<void>
  constructor(readonly secret: string) {
    super()
    this.initialized = this.setup(secret)
  }
  private async signal(slot?: "wake" | "close", value?: string, signal?: AbortSignal) {
    await this.initialized
    const box = slot ? await this.seal(slot, value) : undefined
    const res = await fetch("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ action: "resume", id: this.id, slot, box }),
      keepalive: slot === "close",
      signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    })
    if (!res.ok) throw Error("Reconnect unavailable")
    return res.json()
  }
  close() {
    void this.signal("close", "end").catch(() => {})
  }
  async wake(signal: AbortSignal) {
    const key = newSecret()
    await this.signal("wake", key, signal)
    return key
  }
  async read(signal: AbortSignal) {
    const { box, closed } = await this.signal(undefined, undefined, signal)
    if (closed && (await this.unseal("close", closed).catch(() => null)) === "end") return "end"
    const key = box && (await this.unseal("wake", box).catch(() => null))
    return isSecret(key) && key !== this.secret ? key : undefined
  }
}

export class Invite extends Envelope {
  constructor(private recovering = false) {
    super()
  }
  private owner = token()
  private abort = new AbortController()
  private created = false
  private turn = false
  private acknowledge?: () => void
  expires = Date.now() + 300000
  private check() {
    if (this.abort.signal.aborted || Date.now() > this.expires)
      throw Error("This code expired. Make a new one on your Mac.")
  }
  private async api(action: string, slot?: Field, box?: string, delivered?: Promise<void>) {
    const closing = action === "end"
    if (!closing) this.check()
    const payload = {
      action,
      id: this.id,
      slot,
      box,
      owner:
        closing || action === "turn" || action === "create" || (action === "send" && slot === "offer")
          ? this.owner
          : undefined,
    }
    const perform = () =>
      fetch("/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: closing ? undefined : AbortSignal.any([this.abort.signal, AbortSignal.timeout(10000)]),
        keepalive: closing,
      })
    // The QR can be scanned before a newly created room is visible to the
    // phone's request. Reuse the exact encrypted hello. Never create a new
    // room or change the invitation's lifetime when retrying.
    const hello = action === "send" && slot === "hello"
    const retryDelays = [350, 650, 900, 1250, 1650]
    const retryable = action === "read" || action === "send"
    let uncertain = false
    let response: Response
    for (let attempt = 0; ; attempt++) {
      // The owner's final keepalive must outlive the polling loop.
      if (!closing) this.check()
      try {
        response = await perform()
        // The answer receipt has no payload to consume. A successful
        // status is sufficient even if the response body is cut short.
        if (response.ok && delivered) return
        // Keep interrupted reads inside the request retry budget.
        if (response.ok && retryable) return await response.json()
        if (closing) break
        if (hello && response.status === 410) {
          // On a network change, the phone can detect the outage first.
          // The current attempt owns this wait and cancels it on retry.
          if (!this.recovering && attempt >= retryDelays.length) break
          await delay(this.recovering ? 1100 : retryDelays[attempt])
          continue
        }
        // A closed room or a throttled retry tells us nothing about a
        // previous lost receipt. Stop posting and wait for the peer.
        if (delivered && uncertain && (response.status === 410 || response.status === 429)) return delivered
        const interrupted = response.status >= 500 || (retryable && response.status === 408)
        if (!interrupted && response.status !== 410) break
        if (interrupted) uncertain = true
        if (attempt >= 1 && !(this.recovering && interrupted)) {
          if (delivered && uncertain) return delivered
          break
        }
      } catch (e) {
        // A lost response may follow a successful write. Only retry reads
        // and identical encrypted sends, which both hosts accept again.
        if (this.abort.signal.aborted || e instanceof SyntaxError) throw e
        uncertain = true
        if (!this.recovering && (!retryable || attempt >= 2)) {
          if (delivered) return delivered
          throw e
        }
      }
      await delay(this.recovering ? 1100 : 850)
    }
    if (response.status === 410)
      throw Error("This code has expired or was used. Scan a new code on your Mac.")
    if (response.status === 429 && action === "create")
      throw Error("Too many pairing requests. Wait a minute, then get a new code.")
    if (response.status === 409) throw Error("This code is already in use. Make a new code on your Mac.")
    if (!response.ok) throw Error("Pairing is unavailable. Check your network and try again.")
    return response.json()
  }
  private async send(field: Field, value: unknown) {
    await this.api("send", field, await this.seal(field, value))
  }
  answerReceived() {
    this.acknowledge?.()
  }
  private async read<T>(field: Field): Promise<T> {
    for (;;) {
      this.check()
      const { box } = await this.api("read", field)
      if (box) {
        return this.unseal(field, box)
      }
      await delay(field === "hello" ? 1900 : 500)
    }
  }
  async create(secret: string) {
    await this.setup(secret)
    this.turn = (await this.api("create")).turn
    this.created = true
    // A canceled attempt may have been created while the request was in flight.
    if (this.abort.signal.aborted) this.dispose()
    this.check()
  }
  async open() {
    const secret = newSecret()
    await this.create(secret)
    const url = location.origin + "/#join=" + secret
    const qr = await QRCode.toDataURL(url, {
      margin: 4,
      width: 600,
      errorCorrectionLevel: "M",
      color: { dark: "#091f40", light: "#ffffff" },
    })
    return { qr }
  }
  async host(pc: RTCPeerConnection, started: () => void) {
    const nonce = await this.read<string>("hello")
    started()
    let iceServers: RTCIceServer[] | undefined
    if (this.turn) {
      try {
        const result = await this.api("turn")
        if (Array.isArray(result.iceServers)) {
          pc.setConfiguration({ ...pc.getConfiguration(), iceServers: result.iceServers })
          iceServers = result.iceServers
        }
      } catch {
        /* Keep direct connections available during TURN outages. */
      }
    }
    const offer = await complete(pc, await pc.createOffer())
    await this.send("offer", { nonce, offer, iceServers })
    const { nonce: echo, answer } = await this.read<{ nonce: string; answer: Description }>("answer")
    if (nonce !== echo || answer.type !== "answer") throw Error("This phone could not be verified.")
    const code = await compare(offer, answer)
    await pc.setRemoteDescription(answer)
    return code
  }
  async join(secret: string, pc: RTCPeerConnection, prepare: () => void) {
    await this.setup(secret)
    const nonce = token()
    await this.send("hello", nonce)
    const {
      nonce: echo,
      offer,
      iceServers,
    } = await this.read<{ nonce: string; offer: Description; iceServers?: RTCIceServer[] }>("offer")
    if (echo !== nonce || offer.type !== "offer") throw Error("This Mac could not be verified.")
    if (iceServers) {
      if (
        !iceServers.every((i) =>
          [i.urls]
            .flat()
            .every((url) =>
              /^(?:stun|turn|turns):(?:turn|stun)\.cloudflare\.com:\d+(?:\?transport=(udp|tcp))?$/.test(url),
            ),
        )
      )
        throw Error("Unexpected TURN service.")
      pc.setConfiguration({ ...pc.getConfiguration(), iceServers })
    }
    await pc.setRemoteDescription(offer)
    prepare()
    const answer = await complete(pc, await pc.createAnswer())
    const code = await compare(offer, answer)
    const box = await this.seal("answer", { nonce, answer })
    this.check()
    // An incoming DTLS channel proves the host received our exact answer
    // even if HTTPS is still stalled. Session owns the deadline and approval.
    const delivered = new Promise<void>((resolve, reject) => {
      this.acknowledge = resolve
      this.abort.signal.addEventListener("abort", () => reject(Error("Pairing ended.")), { once: true })
    })
    try {
      await Promise.race([this.api("send", "answer", box, delivered), delivered])
    } finally {
      this.acknowledge = undefined
      this.abort.abort()
    }
    return code
  }
  dispose() {
    this.abort.abort()
    if (this.created) {
      this.created = false
      void this.api("end").catch(() => {})
    }
  }
}

// SPDX-License-Identifier: GPL-3.0-only
import { startDemo } from "./host.mjs"
import { chromium, webkit } from "playwright"
import assert from "node:assert/strict"
import { PNG } from "pngjs"
import jsQR from "jsqr"
const url = process.env.POCKET_URL || "http://127.0.0.1:5173"
const site = new Set([
  "https://www.pocketdive.ai",
  "https://getpocketdive.vercel.app",
  "https://pocketdive-cyan.vercel.app",
]).has(url)
  ? "https://pocketdive.ai"
  : url
const out = process.env.SHOTS || "test-results/"
import { mkdirSync } from "node:fs"
mkdirSync(out, { recursive: true })
const web = process.env.WEBKIT === "1",
  deny = process.env.DECLINE === "1"
const liveTab = process.env.TAB === "1"
let localTurn
if (process.env.POCKETDIVE_TEST_TURN) {
  assert(
    /^127\.0\.0\.1:[0-9]+$/.test(process.env.POCKETDIVE_TEST_TURN) && process.env.POCKETDIVE_TEST_PASSWORD,
  )
  localTurn = {
    urls: "turn:" + process.env.POCKETDIVE_TEST_TURN,
    username: "probe",
    credential: process.env.POCKETDIVE_TEST_PASSWORD,
  }
}
const browser = await chromium.launch({
  channel: liveTab ? "chrome" : undefined,
  args: liveTab
    ? ["--auto-select-tab-capture-source-by-title=Pocketdive Sample Tab", "--no-proxy-server"]
    : ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--no-proxy-server"],
})
const mobile = web ? await webkit.launch() : browser
const mac = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
const phone = await mobile.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true })
if (process.env.MEDIA) {
  for (const p of process.env.MEDIA === "mac" ? [mac] : [mac, phone])
    await p.context().grantPermissions(["camera", "microphone", "local-network-access"])
}
let helper

if (process.env.HELPER === "1") {
  await mac.context().grantPermissions(["local-network-access"], { origin: site })
  await mac.exposeFunction("testOpenNative", async (auth) => {
    assert(/^[a-f0-9]{64}$/.test(auth))
    helper = await startDemo(auth, true)
  })
  // Replace only the OS launch. The real loopback protocol runs against -demo.
  await mac.route(/(assets\/index-.*\.js|src\/voice.ts)(\?.*)?$/, async (route) => {
    const response = await route.fetch()
    const code = await response.text()
    const changed = code.replace(
      /location.href\s*=\s*["`']pocketdive-voice:\/\/connect\/#["`']\s*\+\s*(\w+)/,
      "window.testOpenNative($1)",
    )
    assert.notEqual(changed, code)
    await route.fulfill({ response, body: changed })
  })
}
const button = (p, name) => p.getByRole("button", { name, exact: true })
const shot = (p, file) =>
  process.env.SHOTS &&
  p.screenshot({
    path: out + file + ".png",
    animations: "disabled",
    mask: [p.locator(".digits,.connected button,.phoneBrand small,.qrbox")],
  })
for (const [label, page] of [
  ["mac", mac],
  ["phone", phone],
]) {
  page.setDefaultTimeout(18000)
  page.on("pageerror", (e) => console.log(label, "script error", e.message))
  page.on("console", (m) => {
    if (m.text().startsWith("ICE")) console.log(label, m.text().slice(0, 125))
  })
  page.on("response", (r) => {
    if (r.status() >= 400)
      console.log(
        label,
        new URL(r.url()).pathname,
        r.status(),
        r.request().postDataJSON()?.action,
        r.request().postDataJSON()?.slot,
      )
  })
  await page.addInitScript(
    ({ liveTab, simulate, localTurn }) => {
      const RTC = window.RTCPeerConnection
      window.RTCPeerConnection = class extends RTC {
        constructor(...args) {
          if (localTurn) args[0] = { ...args[0], iceTransportPolicy: "relay", iceServers: [localTurn] }
          super(...args)
          window.pctest = this
          this.addEventListener("icecandidate", (e) =>
            console.log(
              "ICE",
              e.candidate?.type || "done",
              e.candidate?.address?.endsWith(".local") ? "mdns" : "ip",
            ),
          )
          this.addEventListener("connectionstatechange", () => console.log("ICE", this.connectionState))
          this.addEventListener("signalingstatechange", () =>
            console.log(
              "ICE",
              this.signalingState,
              "candidates",
              this.remoteDescription?.sdp.match(/a=candidate:/g)?.length,
              this.localDescription?.sdp.match(/a=candidate:/g)?.length,
            ),
          )
        }
      }
      let cs = 0
      function canvasVideo() {
        const canvas = document.createElement("canvas")
        canvas.width = 1280
        canvas.height = 800
        const ctx = canvas.getContext("2d")
        const fill = cs++ % 2 ? "#2154af" : "#015459"
        const timer = setInterval(() => {
          ctx.fillStyle = fill
          ctx.fillRect(0, 0, 1280, 800)
          ctx.fillStyle = "#fff"
          ctx.font = "54px sans-serif"
          ctx.fillText("Testing screen " + cs, 64, 100)
          ctx.fillRect((Date.now() / 6) % 1200, 560, 60, 80)
        }, 65)
        const stream = canvas.captureStream(15)
        const video = stream.getVideoTracks()[0]
        const settings = video.getSettings.bind(video)
        video.getSettings = () => ({ ...settings(), displaySurface: "monitor" })
        window.shares = (window.shares || []).concat([video])
        return stream
      }
      if (simulate) {
        const replace = RTCRtpSender.prototype.replaceTrack
        RTCRtpSender.prototype.replaceTrack = async function (t) {
          try {
            return await replace.call(this, t)
          } catch (e) {
            console.error("replaceTrack", e.message)
            throw e
          }
        }
        window.mediaTest = navigator.mediaDevices
        Object.getPrototypeOf(navigator.mediaDevices).getUserMedia = async (constraints) => {
          if (constraints.video) {
            try {
              const v = canvasVideo()
              console.log("ICE synthetic camera created")
              return v
            } catch (e) {
              console.error("canvas", e.message)
              throw e
            }
          }
          const ctx = new AudioContext()
          const source = ctx.createOscillator()
          const dest = ctx.createMediaStreamDestination()
          source.frequency.value = 440
          source.connect(dest)
          source.start()
          await ctx.resume()
          window.testSound = { ctx, source }
          return dest.stream
        }
      }
      if (liveTab && navigator.mediaDevices?.getDisplayMedia) {
        const share = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getDisplayMedia = async (o) => {
          try {
            const s = await share(o)
            console.log("ICE captured", s.getVideoTracks()[0].getSettings().displaySurface)
            return s
          } catch (e) {
            console.error(e.toString())
            throw e
          }
        }
      }
      if (navigator.mediaDevices && !liveTab)
        navigator.mediaDevices.getDisplayMedia = async () => canvasVideo()
    },
    { liveTab, simulate: web && label === "phone", localTurn },
  )
}
async function stats(p) {
  return p.evaluate(async () => {
    const pc = window.pctest
    if (!pc) return "no peer"
    const stats = await pc.getStats()
    return [
      pc.connectionState,
      pc.signalingState,
      pc.getTransceivers().map((t) => [t.mid, t.currentDirection]),
      [...stats.values()]
        .filter((i) => i.type === "inbound-rtp")
        .map((i) => [i.kind, i.bytesReceived, i.framesDecoded, i.totalAudioEnergy]),
    ]
  })
}
async function actualVideo(p, selector) {
  await p.waitForFunction((sel) => {
    const video = document.querySelector(sel)
    return video?.videoWidth > 0 && video.readyState >= 2
  }, selector)
}
try {
  if (liveTab) {
    const sample = await mac.context().newPage()
    await sample.setContent(
      '<title>Pocketdive Sample Tab</title><body style="font: 80px sans-serif;color:white;background:#1054cb;padding:60px">Pocketdive<br/>Browser tab test</body>',
    )
    await mac.bringToFront()
  }
  const lateScan = process.env.LATE_SCAN
  if (lateScan) {
    assert.equal(url, "http://127.0.0.1:5173")
    await mac.clock.install()
  }
  await mac.goto(url)
  await mac.locator(".qrbox img").or(button(mac, "New pairing code")).waitFor()
  if (await button(mac, "New pairing code").isVisible()) {
    throw Error("No QR issued. " + (await mac.locator(".paper p").innerText()))
  }
  const project = mac.locator(".project")
  assert.match(await project.innerText(), /Free and open source\./)
  const gitHub = project.getByRole("link", { name: "GitHub", exact: true })
  assert.equal(await gitHub.getAttribute("href"), "https://github.com/Samraaj/Pocketdive")
  const source = project.getByRole("link", { name: "Source code", exact: true })
  if (await mac.getByRole("link", { name: "Download for Mac" }).count()) {
    assert.match(await source.getAttribute("href"), /^\/downloads\/Pocketdive-\d+\.\d+\.\d+-source\.zip$/)
  } else {
    assert.equal(await source.getAttribute("href"), "https://pocketdive.ai/source/Pocketdive-source.zip")
  }
  await mac.evaluate(() => document.fonts.ready)
  const png = PNG.sync.read(
    Buffer.from((await mac.locator(".qrbox img").getAttribute("src")).split(",")[1], "base64"),
  )
  const invite = jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data
  assert.equal(new URL(mac.url()).origin, site)
  assert(invite.startsWith(site + "/#join="), "Unexpected website QR origin")
  const release = mac
    .waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/pair" && r.request().postDataJSON()?.action === "end",
      { timeout: 35000 },
    )
    .then(
      (r) => r.ok(),
      () => false,
    )
  // Exercise dropped messages and a lost acknowledgement after the Mac
  // has received the answer. Only the local synthetic fixture may do this.
  const drop = process.env.PAIR_DROP
  let injected = false
  if (drop) assert.equal(url, "http://127.0.0.1:5173")
  if (drop === "body") {
    await phone.addInitScript(() => {
      const request = window.fetch
      window.fetch = async (path, options) => {
        const response = await request(path, options)
        if (
          !window.interrupted &&
          path === "/api/pair" &&
          JSON.parse(options.body).slot === "offer" &&
          response.ok
        ) {
          window.interrupted = true
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("Connection lost after headers"))
              },
            }),
          )
        }
        return response
      }
    })
  } else if (drop) {
    assert(["hello", "offer", "answer", "ack"].includes(drop))
    await phone.route("**/api/pair", async (route) => {
      const { slot } = route.request().postDataJSON()
      if (injected || slot !== (drop === "ack" ? "answer" : drop)) return route.continue()
      injected = true
      if (drop === "ack") {
        assert((await route.fetch()).ok())
        assert(await release)
      }
      await route.abort("failed")
    })
  }
  if (lateScan) {
    await mac.clock.fastForward(285000)
    await button(mac, "How it works").click()
    await mac.getByRole("dialog").waitFor()
  }
  if (process.env.NO_STORAGE) {
    assert.equal(url, "http://127.0.0.1:5173")
    await phone.addInitScript(() => {
      const write = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === "pocketdive.rejoin.v2") throw new DOMException("Storage full", "QuotaExceededError")
        return write.call(this, key, value)
      }
    })
  }
  await phone.goto(invite)
  console.log("QR decoded, opened in " + (web ? "WebKit" : "Chromium"))
  await mac.locator(".digits").waitFor({ timeout: 32000 })
  assert(await release, "Desktop host must delete the pairing room after connecting")
  console.log("PASS desktop host removed the pairing room")
  const code = await phone.locator(".digits").innerText()
  const digits = code.replace(/\s/g, "")
  assert(/^\d{6}$/.test(digits) && (await mac.locator(".digits").inputValue()) === "")
  assert(await button(mac, "Connect my phone").isDisabled())
  assert.equal(await phone.evaluate(() => location.hash), "")
  for (const p of [mac, phone]) {
    assert(await p.evaluate(() => window.pctest.getSenders().every((s) => s.track === null)))
  }
  if (drop) {
    assert(drop === "body" ? await phone.evaluate(() => window.interrupted) : injected)
    console.log("PASS recovered from dropped pairing message", drop)
  }
  console.log("PASS code required and no media before approval")
  if (lateScan) {
    await mac.getByRole("dialog").waitFor({ state: "hidden" })
    await mac.waitForFunction(() => document.activeElement?.matches("input.digits"))
    await mac.clock.fastForward(20000)
    assert(await mac.locator(".digits").isVisible())
    console.log("PASS late scan closed help, focused approval and survived QR expiry")
  }
  if (lateScan === "expire") {
    await button(mac, "How it works").click()
    await mac.clock.fastForward(41000)
    await mac.getByRole("dialog").waitFor({ state: "hidden" })
    await button(mac, "New pairing code").waitFor()
    await phone.getByText("Session closed").waitFor()
    console.log("PASS approval deadline closed help and exposed restart")
  } else if (deny || process.env.WRONG) {
    if (process.env.WRONG) {
      const wrong = String((Number(digits) + 1) % 1000000).padStart(6, "0")
      await mac.locator(".digits").fill(wrong)
      await button(mac, "Connect my phone").click()
      await mac.getByText(/didn’t match/).waitFor()
    } else await button(mac, "Decline").click()
    await phone.getByText("Session closed").waitFor()
    const replay = await browser.newPage()
    await replay.goto(invite)
    await replay.getByText("Session closed").waitFor({ timeout: 10000 })
    await replay.close()
    console.log("PASS decline and replay rejection")
  } else {
    if (drop) {
      await mac.locator(".digits").fill(digits.slice(0, 5))
      await mac.locator(".digits").press("Enter")
      assert(await button(mac, "Connect my phone").isDisabled())
    }
    await mac.locator(".digits").fill(digits)
    if (drop) await mac.locator(".digits").press("Enter")
    else await button(mac, "Connect my phone").click()
    await phone.getByText("Ready for a screen").waitFor()
    if (process.env.NO_STORAGE) {
      const warning = /Refreshing will require a new scan/
      await phone.getByRole("alert").filter({ hasText: warning }).waitFor()
      await button(phone, "Help").click()
      await phone.getByRole("button", { name: /Your connection|Privacy and permissions/ }).click()
      const dialog = phone.getByRole("dialog")
      await dialog.getByText(warning).waitFor()
      assert.doesNotMatch(await dialog.innerText(), /keeps an encrypted reconnect key/)
      await phone.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      console.log("PASS failed save warns before refresh and in Help")
    }
    for (const page of [mac, phone]) {
      assert.doesNotMatch(await page.locator("body").innerText(), /Via TURN|\bDirect\b|WebRTC|Safari/)
    }
    if (localTurn) {
      await mac.waitForFunction(async () => {
        const stats = await window.pctest.getStats()
        const entries = [...stats.values()]
        const selected = entries.find((r) => r.type === "transport")?.selectedCandidatePairId
        const pair = selected
          ? stats.get(selected)
          : entries.find((r) => r.type === "candidate-pair" && r.nominated && r.state === "succeeded")
        return (
          pair &&
          [pair.localCandidateId, pair.remoteCandidateId].some(
            (id) => stats.get(id)?.candidateType === "relay",
          )
        )
      })
      console.log("PASS forced TURN transport reported by active candidate pair")
    }
    await shot(phone, "empty")
    if (liveTab) await mac.bringToFront()
    await button(mac, "Share a screen").click()
    await actualVideo(phone, ".screenVideo video")
    console.log("Screen 1 received")
    if (liveTab) await mac.bringToFront()
    await button(mac, "Add another screen").click()
    await button(phone, liveTab ? "Tab 2" : "Screen 2").click()
    await actualVideo(phone, ".screenVideo video")
    if (!liveTab) assert(await phone.locator(".screenVideo video").evaluate((v) => v.videoWidth === 1280))
    console.log("Screen 2 received")
    await shot(phone, "two")
    assert.equal(await phone.locator(".pad,.typing,.shortcuts").count(), 0)
    await phone.locator(".viewport").tap()
    await button(phone, "Zoom in").click()
    await button(phone, "Reset zoom").click()
    await button(phone, "Expand screen").click()
    await button(phone, "Unmute").waitFor()
    await button(phone, "Exit full screen").click()
    await phone.setViewportSize({ width: 844, height: 390 })
    await shot(phone, "landscape")
    await phone.setViewportSize({ width: 393, height: 852 })
    if (process.env.HELPER === "1") {
      await button(mac, "Connect Mac app").click()
      await button(mac, "Disconnect voice").waitFor()
      await phone.getByText("Talk to Skydive", { exact: true }).waitFor()
      assert(!helper.events.includes("voice 1"))
    }
    if (process.env.REJOIN) {
      if (!liveTab) {
        await button(phone, "Camera").click()
        await actualVideo(mac, ".stage video")
        await button(phone, "Unmute").click()
        await mac.getByText("Mic on", { exact: true }).waitFor()
        if (helper) await helper.until((e) => e.includes("voice 1"))
      }
      const rooms = new Set()
      let repeatedRoom = false
      if (process.env.DROP_REAPPROVAL) {
        mac.on("request", (request) => {
          if (!request.url().endsWith("/api/pair")) return
          const { action, id } = request.postDataJSON()
          if (action !== "create") return
          if (rooms.has(id)) repeatedRoom = true
          rooms.add(id)
        })
        assert.equal(url, "http://127.0.0.1:5173")
        await mac.evaluate(() => {
          const send = RTCDataChannel.prototype.send
          window.lostApprovals = 0
          RTCDataChannel.prototype.send = function (data) {
            if (
              typeof data === "string" &&
              JSON.parse(data).type === "approved" &&
              window.lostApprovals < 2
            ) {
              window.lostApprovals++
              this.close()
              return
            }
            return send.call(this, data)
          }
        })
      }
      await phone.context().setOffline(true)
      await phone.evaluate(() => window.pctest.close())
      await mac.getByText("Reconnecting…", { exact: true }).waitFor()
      if (helper) await helper.until((e) => e.includes("voice 0"))
      await phone.context().setOffline(false)
      for (const attempt of ["interruption", "reload"]) {
        if (attempt === "reload") await phone.reload()
        else if (process.env.DROP_REAPPROVAL)
          await mac.waitForFunction(() => window.lostApprovals === 2, null, { timeout: 60000 })
        await actualVideo(phone, ".screenVideo video")
        await mac.getByText("Phone connected", { exact: true }).waitFor()
        assert.equal(await button(phone, liveTab ? "Tab 2" : "Screen 2").getAttribute("aria-pressed"), "true")
        assert.equal(await button(phone, "Camera").getAttribute("aria-pressed"), "false")
        assert.equal(await button(phone, "Unmute").getAttribute("aria-pressed"), "false")
        if (!liveTab)
          assert(
            await mac.evaluate(
              () => window.shares.length === 2 && window.shares.every((t) => t.readyState === "live"),
            ),
          )
        if (process.env.DROP_REAPPROVAL) {
          assert(rooms.size >= 3)
          assert(!repeatedRoom, "A reconnect reused an already consumed wake")
        }
        if (helper) await button(mac, "Disconnect voice").waitFor()
        console.log(
          "PASS",
          attempt,
          "kept both approved shares, restored selected screen with mic and camera off",
        )
      }
      if (helper) {
        assert.equal(helper.events.filter((x) => x === "session browser").length, 1)
        helper.events.splice(0)
      }
    }
    if (!liveTab) {
      if (web)
        console.log(
          "media",
          await phone.evaluate(() => [
            !!window.mediaTest,
            String(navigator.mediaDevices.getUserMedia).slice(0, 50),
          ]),
        )
      await button(phone, "Camera").click()
      await actualVideo(mac, ".stage video")
      await button(phone, "Unmute").click()
      await mac.getByText("Mic on", { exact: true }).waitFor()

      let found = false
      for (let n = 0; n < 60; n++) {
        const info = await stats(mac)
        // With muted playback, inbound totalAudioEnergy may remain 0. Measure
        // decoded samples with the Mac analyser, then check the native PCM peak.
        const meter = await mac.locator(".line .meter div").evaluate((e) => parseFloat(e.style.width) || 0)
        if (info[3].some((i) => i[0] === "audio" && i[1] > 3000) && meter > 1) {
          found = true
          break
        }
        await new Promise((r) => setTimeout(r, 150))
      }
      if (!found) {
        console.log(
          "Signal",
          await phone.evaluate(async () =>
            [...(await window.pctest.getStats()).values()]
              .filter((i) => i.type === "media-source" && i.kind === "audio")
              .map((i) => [i.totalAudioEnergy, i.audioLevel]),
          ),
          "Peak nonzero",
          helper?.events.some((x) => /^peak [1-9]/.test(x)),
          "sent",
          helper?.events.length,
        )
      }
      assert(found, "Expected audible test signal")
      console.log("PASS Mac camera frames and decoded non-silent microphone samples")
      await shot(mac, "mac")
      await shot(phone, "phone")
      await button(phone, "Flip camera").click()
      await actualVideo(mac, ".stage video")
      await button(phone, "Camera").click()
      if (helper) {
        await helper.until((e) => e.some((x) => x.startsWith("peak ") && parseInt(x.slice(5)) > 50))
        assert.equal(helper.events.filter((x) => x === "voice 1").length, 1)
        console.log("PASS browser WebRTC → audio worklet → non-silent 24 kHz PCM in Pocketdive demo")
      }
      await button(phone, "Mute").click()
      if (helper) {
        await helper.until((e) => e.includes("voice 0"))
        await button(phone, "Unmute").click()
        await helper.until((e) => e.filter((x) => x === "voice 1").length === 2)
        await button(mac, "Disconnect voice").click()
        await helper.until((e) => e.filter((x) => x === "voice 0").length === 2)
        await button(phone, "Mute").click()
        console.log("PASS mute, unmute and Mac disconnect release audio")
      }
      await mac.getByText("Phone camera is off").waitFor()
      await mac.getByText("Mic off", { exact: true }).waitFor()
      // Hold camera permission open while the mic is already transmitting.
      await button(phone, "Unmute").click()
      await mac.getByText("Mic on", { exact: true }).waitFor()
      await phone.evaluate(() => {
        window.liveMic = window.pctest.getSenders().find((s) => s.track?.kind === "audio").track
        const media = navigator.mediaDevices
        const get = media.getUserMedia.bind(media)
        media.getUserMedia = async (constraints) => {
          if (constraints.video) {
            media.getUserMedia = get
            await new Promise((resolve) => (window.allowCamera = resolve))
          }
          return get(constraints)
        }
      })
      await button(phone, "Camera").tap()
      await phone.waitForFunction(() => !!window.allowCamera)
      assert(await button(phone, "Mute").isEnabled(), "Mute unavailable during camera prompt")
      await button(phone, "Mute").tap()
      assert.equal(await phone.evaluate(() => window.liveMic.readyState), "ended")
      await mac.getByText("Mic off", { exact: true }).waitFor()
      assert(await button(phone, "Unmute").isDisabled())
      await phone.evaluate(() => window.allowCamera())
      await actualVideo(mac, ".stage video")
      assert(await button(phone, "Unmute").isEnabled())
      await button(phone, "Camera").tap()
      await mac.getByText("Phone camera is off").waitFor()
      console.log("PASS mute during camera permission, mic stayed off after camera started")
      console.log("Camera and microphone toggled off")
    }
    await button(mac, liveTab ? "Stop sharing Tab 2" : "Stop sharing Screen 2").click()
    await actualVideo(phone, ".screenVideo video")
    await button(mac, liveTab ? "Stop sharing Tab 1" : "Stop sharing Screen 1").click()
    await phone.getByText("Ready for a screen").waitFor()
    if (liveTab) await mac.bringToFront()
    await button(mac, "Share a screen").click()
    await actualVideo(phone, ".screenVideo video")
    await button(phone, "Close").click()
    await mac.getByText("Session closed").waitFor()
    assert(await phone.evaluate(() => sessionStorage.getItem("pocketdive.rejoin.v2") === null))
    if (!liveTab) assert(await mac.evaluate(() => window.shares.every((t) => t.readyState === "ended")))
    console.log("PASS screen removal, re-add, disconnection and track cleanup")
  }
} catch (e) {
  for (const p of [mac, phone]) {
    console.log(
      "Browser state",
      await p
        .locator("h2")
        .allTextContents()
        .catch(() => []),
      await stats(p).catch(() => null),
    )
  }
  console.error(
    String(e)
      .replace(/#(?:join|connect)=[^ ]+/g, "[redacted]")
      .replace(/\b\d{3} \d{3}\b/g, "[redacted]")
      .slice(0, 450),
  )
  process.exitCode = 1
} finally {
  helper?.child.kill()
  await browser.close()
  if (web) await mobile.close()
}

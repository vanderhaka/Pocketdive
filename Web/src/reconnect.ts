// SPDX-License-Identifier: GPL-3.0-only
import { isSecret, Recovery } from "./pair"

// While the transport is down the phone requests a new one-use room. The
// Mac waits for a valid request before allocating a peer or asking for TURN.
// Only this loop may schedule an attempt. A superseded fetch cannot start one.
export class Reconnect {
  private controller?: AbortController
  private timer?: number
  private since = Date.now()
  private attempted = ""
  private paused = false
  private failures = 0
  constructor(
    private phone: boolean,
    private mailbox: Recovery,
    private connect: (key: string, mailbox: Recovery) => void,
    private ended: () => void,
    private previous?: Recovery,
  ) {}
  stop() {
    clearTimeout(this.timer)
    this.controller?.abort()
    this.controller = undefined
    this.paused = true
  }
  schedule = (failed = false) => {
    this.stop()
    this.paused = false
    if (this.phone && document.hidden) return
    const pause = failed ? Math.min(10000, 500 * 2 ** Math.min(5, this.failures++)) : 0
    this.timer = window.setTimeout(() => void this.poll(), pause)
  }
  // A Close can land just after a wake request. Keep checking only for
  // authenticated revocation during negotiation, without spawning another room.
  private async watchClose(box: Recovery, signal: AbortSignal) {
    if (signal.aborted) return
    try {
      if ((await box.read(signal)) === "end" && !signal.aborted) return this.ended()
    } catch {
      // Transport recovery already owns timeout and retry.
    }
    if (!signal.aborted) this.timer = window.setTimeout(() => void this.watchClose(box, signal), 3000)
  }
  private async poll() {
    if (this.paused || (this.phone && document.hidden)) return
    const ctl = (this.controller = new AbortController())
    try {
      for (const box of [this.mailbox, this.previous]) {
        if (!box) continue
        let key = await box.read(ctl.signal)
        if (ctl.signal.aborted) return
        if (key === "end") return this.ended()
        if (this.phone) key = await box.wake(ctl.signal)
        if (ctl.signal.aborted) return
        if (key && key !== this.attempted) {
          this.attempted = key
          this.paused = true
          this.timer = window.setTimeout(() => void this.watchClose(box, ctl.signal), 1500)
          this.connect(key, box)
          return
        }
      }
      this.failures = 0
    } catch {
      if (ctl.signal.aborted) return
      this.schedule(true)
      return
    }
    const elapsed = Date.now() - this.since
    this.timer = window.setTimeout(
      () => void this.poll(),
      elapsed > 120000 ? 12000 : elapsed > 15000 ? 3000 : 800,
    )
  }
}

// SPDX-License-Identifier: GPL-3.0-only
import AppKit
import CryptoKit
import Foundation

// Exercise the same URL parser, approval pipe, meter and teardown as a browser.
// This path runs only with the synthetic host. It cannot select a device or
// invoke Skydive. No invitation, secret or comparison code is printed.
@MainActor
extension Model {
  enum TestError: Error { case unavailable, timeout, unexpected }

  func testQuit() async throws {
    guard testMode else { throw TestError.unavailable }
    let sample = Model()
    sample.testMode = true
    sample.pocket = true
    for invalid in ["0", "01", "4294967296", "2 extra"] {
      sample.event("voice 1 " + invalid)
      guard !sample.voice else { throw TestError.unexpected }
    }
    sample.event("voice 1 4294967295")
    guard sample.voice else { throw TestError.unexpected }
    sample.event("voice 0")
    guard !sample.voice else { throw TestError.unexpected }
    sample.pocket = false
    sample.testMode = false
    var restores = 0
    var replies: [Bool] = []
    var muted = false
    var canRestore = true
    sample.restoreInput = { restores += 1; return canRestore }
    sample.listening.simulatedStop = { muted }
    sample.voice = true
    sample.listening.start(remote: true)
    func quit() -> NSApplication.TerminateReply {
      sample.prepareToQuit(hasSavedInput: false) { replies.append($0) }
    }
    guard quit() == .terminateLater, !sample.voice, sample.listening.stopping,
      replies.isEmpty, restores == 0 else { throw TestError.unexpected }
    muted = true
    try await waitFor { !replies.isEmpty }
    guard replies == [true], restores == 1 else { throw TestError.unexpected }

    // A saved route needs passive confirmation, even when Quit arrives
    // during launch recovery. Failed verification must allow another try.
    muted = false
    sample.listening.verifyOnly = true
    sample.route()
    guard sample.listening.stopping, quit() == .terminateLater,
      quit() == .terminateLater else { throw TestError.unexpected }
    await sample.listening.work?.value
    try await waitFor { replies.count == 2 }
    guard replies == [true, false], restores == 1, sample.listening.verifyOnly else {
      throw TestError.unexpected
    }
    muted = true
    guard quit() == .terminateLater else { throw TestError.unexpected }
    try await waitFor { replies.count == 3 }
    guard replies.last == true, restores == 2, !sample.listening.verifyOnly else {
      throw TestError.unexpected
    }

    guard sample.prepareToQuit(hasSavedInput: true, reply: { replies.append($0) }) == .terminateLater,
      sample.listening.verifyOnly else { throw TestError.unexpected }
    try await waitFor { replies.count == 4 }
    guard replies.last == true, restores == 3 else { throw TestError.unexpected }

    canRestore = false
    guard quit() == .terminateLater else { throw TestError.unexpected }
    try await waitFor { replies.count == 5 }
    guard replies.last == false, restores == 4 else { throw TestError.unexpected }
    canRestore = true
    guard quit() == .terminateNow, restores == 5 else {
      throw TestError.unexpected
    }
  }

  func testVoice() async throws {
    guard testMode, child == nil else { throw TestError.unavailable }
    let key = SymmetricKey(size: .bits256)
    let hex = key.withUnsafeBytes { bytes in bytes.map { String(format: "%02x", $0) }.joined() }
    connectBrowser(URL(string: "pocketdive-voice://connect/#" + hex)!)
    defer { stop() }
    guard browser, child?.arguments == ["-panel", "-web-voice", "-demo"] else {
      throw TestError.unavailable
    }
    share(true)
    guard browser, !running, qr == nil else { throw TestError.unexpected }
    try await waitFor { self.webReady }
    var request = URLRequest(url: URL(string: "ws://127.0.0.1:49877/voice")!)
    request.setValue("http://127.0.0.1:5173", forHTTPHeaderField: "Origin")
    let ws = URLSession.shared.webSocketTask(with: request)
    ws.resume()
    defer { ws.cancel(with: .normalClosure, reason: nil) }
    let code = String(Int.random(in: 100000...999999))
    func proof(_ role: String) -> String {
      let message = Data(("pocketdive-voice-v1/" + role + "/" + code).utf8)
      return Data(HMAC<SHA256>.authenticationCode(for: message, using: key)).base64EncodedString()
    }
    let auth = try JSONSerialization.data(withJSONObject: ["code": code, "proof": proof("browser")])
    try await ws.send(.string(String(decoding: auth, as: UTF8.self)))
    for stage in ["confirm", "ready"] {
      guard case .string(let text) = try await ws.receive(),
        let message = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String],
        message["stage"] == stage, message["proof"] == proof("mac")
      else { throw TestError.unexpected }
    }
    let frame = Data(repeating: 64, count: 960)
    try await ws.send(.data(frame))
    try await waitFor { self.connected && self.voice && self.level > 0 }
    try await ws.send(.string("mute"))
    try await waitFor { self.connected && !self.voice && self.level == 0 }
    try await ws.send(.data(frame))
    try await waitFor { self.voice }
    ws.cancel(with: .normalClosure, reason: nil)
    try await waitFor { !self.connected && !self.voice && !self.browser && self.child == nil }
  }

  private func waitFor(_ condition: () -> Bool) async throws {
    for _ in 0..<150 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    throw TestError.timeout
  }
}

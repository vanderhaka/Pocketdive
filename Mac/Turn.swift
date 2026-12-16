// SPDX-License-Identifier: GPL-3.0-only
import CryptoKit
import Foundation

// A private beta install can be enrolled for metered TURN. This is a
// per-install capability, never a Cloudflare token or a QR credential.
enum TurnAccess {
  private static let name = "privateTurnAccess." + pocketdiveSite.host!
  private static let defaults = UserDefaults.standard
  static var access: String? { defaults.string(forKey: name) }

  static func enrollmentID() -> String {
    let value: String
    if let existing = access {
      value = existing
    } else {
      value = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).map { String(format: "%02x", $0) }.joined() }
      defaults.set(value, forKey: name)
    }
    return SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }
}

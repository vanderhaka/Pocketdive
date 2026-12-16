// SPDX-License-Identifier: GPL-3.0-only
import CoreAudio
import Foundation

enum Inputs {
  static let system = AudioObjectID(kAudioObjectSystemObject)
  static func property(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    .init(
      mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain)
  }
  static func string(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
    var a = property(selector)
    var n = UInt32(MemoryLayout<CFString?>.size)
    var s: Unmanaged<CFString>?
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &n, &s) == noErr else { return nil }
    return s?.takeRetainedValue() as String?
  }
  static var devices: [AudioDeviceID] {
    var a = property(kAudioHardwarePropertyDevices)
    var n: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &n) == noErr, n > 0 else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(n) / 4)
    guard AudioObjectGetPropertyData(system, &a, 0, nil, &n, &ids) == noErr else { return [] }
    return ids
  }
  static let cableName = "BlackHole 2ch"
  static var cable: AudioDeviceID? {
    devices.first { string($0, kAudioObjectPropertyName) == cableName }
  }
  static var current: AudioDeviceID {
    var a = property(kAudioHardwarePropertyDefaultInputDevice)
    var n: UInt32 = 4
    var id: AudioDeviceID = 0
    _ = AudioObjectGetPropertyData(system, &a, 0, nil, &n, &id)
    return id
  }
  static func select(_ id: AudioDeviceID) -> Bool {
    var a = property(kAudioHardwarePropertyDefaultInputDevice)
    var value = id
    return AudioObjectSetPropertyData(system, &a, 0, nil, 4, &value) == noErr
  }
  static let saved = "inputBeforePocketdive"
  static func activate() -> Bool {
    guard let target = cable else { return false }
    let old = current
    if old == target { return true }
    guard let uid = string(old, kAudioDevicePropertyDeviceUID) else { return false }
    UserDefaults.standard.set(uid, forKey: saved)
    if select(target) { return true }
    UserDefaults.standard.removeObject(forKey: saved)
    return false
  }
  static var hasSavedInput: Bool { UserDefaults.standard.string(forKey: saved) != nil }
  static func restore() -> Bool {
    guard let uid = UserDefaults.standard.string(forKey: saved) else { return true }
    let selected = current
    guard selected != 0, let name = string(selected, kAudioObjectPropertyName) else { return false }
    if name == cableName {
      guard let old = devices.first(where: { string($0, kAudioDevicePropertyDeviceUID) == uid }),
        select(old), current == old else { return false }
    }
    UserDefaults.standard.removeObject(forKey: saved)
    return true
  }
}

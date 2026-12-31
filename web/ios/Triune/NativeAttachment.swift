// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeAttachment: Sendable {
  enum ImportError: LocalizedError {
    case unavailable
    case oversized
    case interrupted

    var errorDescription: String? {
      switch self {
      case .unavailable:
        return "Couldn’t read this file. Choose another file or use the full composer."
      case .oversized:
        return "This file exceeds the attachment limit. Choose a smaller file."
      case .interrupted:
        return "The attachment transfer stopped. Check the draft before trying again."
      }
    }
  }

  static let maximumBytes = 50 * 1_024 * 1_024
  static let chunkBytes = 192 * 1_024

  let name: String
  let mime: String
  let data: Data

  /// Photo provider URLs are temporary. Read inside the import callback, before returning.
  static func read(url: URL, mime: String, limit: Int) async throws -> Self {
    try Task.checkCancellation()
    let maximum = min(maximumBytes, limit)
    let values = try url.resourceValues(forKeys: [
      .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
    ])
    guard url.isFileURL, values.isRegularFile == true, values.isSymbolicLink != true,
      let size = values.fileSize, size >= 0
    else { throw ImportError.unavailable }
    guard size <= maximum else { throw ImportError.oversized }
    let file = try FileHandle(forReadingFrom: url)
    defer { file.closeFile() }
    // A provider can change the file between the metadata check and the read.
    var data = Data()
    while let chunk = try file.read(upToCount: min(chunkBytes, size + 1 - data.count)),
      !chunk.isEmpty
    {
      try Task.checkCancellation()
      guard data.count + chunk.count <= size else { throw ImportError.unavailable }
      data.append(chunk)
    }
    guard data.count == size else { throw ImportError.unavailable }
    return Self(name: url.lastPathComponent, mime: mime, data: data)
  }

  func transfer(_ accept: @MainActor (Int, String) async -> Bool) async throws {
    for offset in stride(from: 0, to: data.count, by: Self.chunkBytes) {
      try Task.checkCancellation()
      let end = min(offset + Self.chunkBytes, data.count)
      let value = data[offset..<end].base64EncodedString()
      guard await accept(offset, value) else { throw ImportError.interrupted }
    }
  }
}

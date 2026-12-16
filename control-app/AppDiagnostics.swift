import AppKit
import Foundation

enum AppDiagnosticLevel: String, Sendable {
    case debug
    case info
    case warn
    case error
}

final class AppDiagnosticLogger: @unchecked Sendable {
    static let shared: AppDiagnosticLogger = {
        let info = Bundle.main.infoDictionary ?? [:]
        let stateDir = info["BridgeStateDir"] as? String
        let version = (info["CFBundleShortVersionString"] as? String) ?? "unknown"
        let maxFileMiB = (info["BridgeDiagnosticMaxFileMiB"] as? NSNumber)?.intValue ?? 8
        return AppDiagnosticLogger(stateDir: stateDir, build: version, maxFileMiB: maxFileMiB)
    }()

    private let queue = DispatchQueue(label: "com.openai.wecomcodexbridge.diagnostics", qos: .utility)
    private let stateDir: String?
    private let build: String
    private let maxFileBytes: UInt64
    private let formatter: ISO8601DateFormatter

    init(stateDir: String?, build: String = "test", maxFileMiB: Int = 8) {
        self.stateDir = stateDir?.hasPrefix("/") == true ? stateDir : nil
        self.build = build
        self.maxFileBytes = UInt64(max(1, maxFileMiB)) * 1_024 * 1_024
        self.formatter = ISO8601DateFormatter()
        self.formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    }

    func record(
        _ event: String,
        level: AppDiagnosticLevel = .info,
        component: String = "control-app",
        operationId: String? = nil,
        outcome: String? = nil,
        durationMs: Int? = nil,
        attributes: [String: String] = [:]
    ) {
        guard stateDir != nil else { return }
        queue.async { [self] in
            var payload: [String: Any] = [
                "schema": "local-diagnostics/v1",
                "timestamp": formatter.string(from: Date()),
                "level": level.rawValue,
                "service": "wecom-codex-control",
                "component": safe(component, limit: 120),
                "event": eventName(event),
                "build": safe(build, limit: 120),
            ]
            if let operationId {
                payload["operationId"] = UUID(uuidString: operationId) == nil
                    ? safe(operationId, limit: 80)
                    : operationId.lowercased()
            }
            if let outcome { payload["outcome"] = safe(outcome, limit: 40) }
            if let durationMs { payload["durationMs"] = max(0, durationMs) }
            for (key, value) in attributes {
                let normalizedKey = key.replacingOccurrences(of: "[^A-Za-z0-9_.-]", with: "_", options: .regularExpression)
                guard !isSensitiveKey(normalizedKey) else {
                    payload[normalizedKey] = "[REDACTED]"
                    continue
                }
                payload[normalizedKey] = safe(value, limit: 1_000)
            }
            guard JSONSerialization.isValidJSONObject(payload),
                  let encoded = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return }
            var line = encoded
            line.append(0x0A)
            try? append(line)
        }
    }

    func flush() {
        queue.sync {}
    }

    @MainActor
    func captureWindow(_ window: NSWindow?) -> Bool {
        guard stateDir != nil,
              let view = window?.contentView,
              !view.bounds.isEmpty,
              let representation = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
        view.cacheDisplay(in: view.bounds, to: representation)
        guard let data = representation.representation(using: .png, properties: [:]),
              !data.isEmpty,
              data.count <= 5 * 1_024 * 1_024 else { return false }
        return queue.sync { [self] in
            do {
                try writePendingScreenshot(data)
                return true
            } catch {
                return false
            }
        }
    }

    func clearPendingScreenshot() {
        queue.sync { [self] in
            guard let fileURL = pendingScreenshotURL() else { return }
            let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values?.isRegularFile == true, values?.isSymbolicLink != true else { return }
            try? FileManager.default.removeItem(at: fileURL)
        }
    }

    private func append(_ data: Data) throws {
        guard let stateDir else { return }
        let directory = URL(fileURLWithPath: stateDir, isDirectory: true)
            .appendingPathComponent("logs", isDirectory: true)
            .appendingPathComponent("control-app", isDirectory: true)
        try ensurePrivateDirectory(directory)
        let day = String(formatter.string(from: Date()).prefix(10))
        let fileURL = try writableFile(in: directory, day: day, incomingBytes: UInt64(data.count))
        let handle = try FileHandle(forWritingTo: fileURL)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
    }

    private func writePendingScreenshot(_ data: Data) throws {
        guard let fileURL = pendingScreenshotURL() else { throw CocoaError(.fileNoSuchFile) }
        let directory = fileURL.deletingLastPathComponent()
        try ensurePrivateDirectory(directory)
        if FileManager.default.fileExists(atPath: fileURL.path) {
            let values = try fileURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else {
                throw CocoaError(.fileWriteInvalidFileName)
            }
            try FileManager.default.removeItem(at: fileURL)
        }
        try data.write(to: fileURL, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: NSNumber(value: 0o600)], ofItemAtPath: fileURL.path)
    }

    private func pendingScreenshotURL() -> URL? {
        guard let stateDir else { return nil }
        return URL(fileURLWithPath: stateDir, isDirectory: true)
            .appendingPathComponent("diagnostics", isDirectory: true)
            .appendingPathComponent("pending-control-app-screenshot.png", isDirectory: false)
    }

    private func ensurePrivateDirectory(_ directory: URL) throws {
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: 0o700)]
        )
        let values = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else {
            throw CocoaError(.fileReadInvalidFileName)
        }
        try FileManager.default.setAttributes([.posixPermissions: NSNumber(value: 0o700)], ofItemAtPath: directory.path)
    }

    private func writableFile(in directory: URL, day: String, incomingBytes: UInt64) throws -> URL {
        let prefix = "control-app.\(day)."
        let candidates = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ).filter { $0.lastPathComponent.hasPrefix(prefix) && $0.pathExtension == "jsonl" }
        let sequence = candidates.compactMap { url -> Int? in
            let parts = url.deletingPathExtension().lastPathComponent.split(separator: ".")
            return parts.last.flatMap { Int($0) }
        }.max() ?? 1
        var selected = directory.appendingPathComponent("\(prefix)\(String(format: "%03d", sequence)).jsonl")
        if FileManager.default.fileExists(atPath: selected.path) {
            let values = try selected.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else { throw CocoaError(.fileWriteInvalidFileName) }
            if UInt64(values.fileSize ?? 0) + incomingBytes > maxFileBytes {
                selected = directory.appendingPathComponent("\(prefix)\(String(format: "%03d", sequence + 1)).jsonl")
            }
        }
        if !FileManager.default.fileExists(atPath: selected.path) {
            guard FileManager.default.createFile(
                atPath: selected.path,
                contents: nil,
                attributes: [.posixPermissions: NSNumber(value: 0o600)]
            ) else { throw CocoaError(.fileWriteUnknown) }
        }
        try FileManager.default.setAttributes([.posixPermissions: NSNumber(value: 0o600)], ofItemAtPath: selected.path)
        return selected
    }

    private func eventName(_ value: String) -> String {
        let normalized = value.lowercased()
            .replacingOccurrences(of: "[^a-z0-9_.-]", with: ".", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return normalized.first?.isLetter == true ? String(normalized.prefix(120)) : "control-app.event"
    }

    private func isSensitiveKey(_ key: String) -> Bool {
        key.range(
            of: "secret|token|authorization|cookie|aeskey|password|credential|prompt|payload|result|content|url",
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    private func safe(_ value: String, limit: Int) -> String {
        var result = value
        result = result.replacingOccurrences(
            of: "(?i)\\bBearer\\s+[A-Za-z0-9._~+/=-]+",
            with: "Bearer [REDACTED]",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: "(?i)\\b(secret|token|authorization|cookie|aeskey|password|credential)\\s*[:=]\\s*[^\\s,;]+",
            with: "$1=[REDACTED]",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: "(?i)https?://[^\\s<>\\\"']+",
            with: "[URL REDACTED]",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: "(?:/Users|/private|/var|/tmp)/[^\\s,;)]+",
            with: "<path>",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: "\\b[A-Za-z0-9_-]{32,}\\b",
            with: "[REDACTED]",
            options: .regularExpression
        )
        return String(result.prefix(limit))
    }
}

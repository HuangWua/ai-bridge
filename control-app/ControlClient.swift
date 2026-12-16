import Foundation

private struct ControlErrorPayload: Codable, Sendable {
    let code: String
    let message: String
}

private struct ControlEnvelope: Codable, Sendable {
    let ok: Bool
    let data: JSONValue?
    let error: ControlErrorPayload?
}

enum ControlClientError: LocalizedError {
    case invalidBundleConfiguration(String)
    case processFailed(String)
    case malformedResponse(String)
    case operationFailed(String)
    case timedOut(Int)
    case cancelled

    static func isCancellation(_ error: Error) -> Bool {
        if case ControlClientError.cancelled = error { return true }
        return error is CancellationError
    }

    var errorDescription: String? {
        switch self {
        case .invalidBundleConfiguration(let message),
             .processFailed(let message),
             .malformedResponse(let message),
             .operationFailed(let message): return message
        case .timedOut(let seconds): return "本地控制操作超过 \(seconds) 秒，已安全终止。请同步状态后重试。"
        case .cancelled: return "操作已取消。"
        }
    }
}

private final class ManagedProcess: @unchecked Sendable {
    enum StopReason { case cancelled, timedOut(Int) }

    private let lock = NSLock()
    private var process: Process?
    private var stopReason: StopReason?

    func attach(_ process: Process) {
        lock.lock()
        self.process = process
        let shouldStop = stopReason != nil
        lock.unlock()
        if shouldStop, process.isRunning { process.terminate() }
    }

    func stop(_ reason: StopReason) {
        lock.lock()
        if stopReason == nil { stopReason = reason }
        let process = self.process
        lock.unlock()
        if process?.isRunning == true { process?.terminate() }
    }

    func currentStopReason() -> StopReason? {
        lock.lock()
        defer { lock.unlock() }
        return stopReason
    }

    func terminateIfRequested() {
        lock.lock()
        let shouldStop = stopReason != nil
        let process = self.process
        lock.unlock()
        if shouldStop, process?.isRunning == true { process?.terminate() }
    }
}

protocol ControlRequesting: Sendable {
    func call(_ request: JSONValue) async throws -> JSONValue
    func cancelActiveCalls()
}

final class ControlClient: ControlRequesting, @unchecked Sendable {
    let nodePath: String
    let helperPath: String
    let configPath: String

    private let processLock = NSLock()
    private var activeProcesses: [UUID: ManagedProcess] = [:]
    private let timeoutOverride: Int?
    private let diagnostics: AppDiagnosticLogger

    init(
        nodePath: String,
        helperPath: String,
        configPath: String,
        timeoutOverride: Int? = nil,
        diagnostics: AppDiagnosticLogger = .shared
    ) {
        self.nodePath = nodePath
        self.helperPath = helperPath
        self.configPath = configPath
        self.timeoutOverride = timeoutOverride
        self.diagnostics = diagnostics
    }

    static func bundled() throws -> ControlClient {
        let info = Bundle.main.infoDictionary ?? [:]
        guard let node = info["BridgeNodePath"] as? String, node.hasPrefix("/") else {
            throw ControlClientError.invalidBundleConfiguration("App 缺少固定 Node.js 路径")
        }
        guard let helper = info["BridgeControlHelperPath"] as? String, helper.hasPrefix("/") else {
            throw ControlClientError.invalidBundleConfiguration("App 缺少固定控制助手路径")
        }
        guard let config = info["BridgeConfigPath"] as? String, config.hasPrefix("/") else {
            throw ControlClientError.invalidBundleConfiguration("App 缺少固定配置路径")
        }
        return ControlClient(nodePath: node, helperPath: helper, configPath: config)
    }

    func cancelActiveCalls() {
        processLock.lock()
        let processes = Array(activeProcesses.values)
        processLock.unlock()
        processes.forEach { $0.stop(.cancelled) }
    }

    func call<T: Decodable & Sendable>(_ request: JSONValue, as type: T.Type) async throws -> T {
        let value = try await call(request)
        do {
            return try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
        } catch {
            throw ControlClientError.malformedResponse("控制助手返回了无法识别的数据：\(error.localizedDescription)")
        }
    }

    func call(_ request: JSONValue) async throws -> JSONValue {
        var instrumented = request
        let operationId = request.value(at: ["operationId"])?.stringValue ?? UUID().uuidString.lowercased()
        instrumented.setValue(.string(operationId), at: ["operationId"])
        let command = instrumented.value(at: ["command"])?.stringValue ?? "unknown"
        var executableHelper = helperPath
        if ["modelCatalog", "memberAccess", "memberMetrics", "privateChatSummary", "privateChatOwners", "codexQuota"].contains(command) {
            guard let reader = Bundle.main.url(forResource: "ConsoleRead", withExtension: "mjs") else {
                throw ControlClientError.invalidBundleConfiguration("未找到控制台只读组件，请重新安装控制台。")
            }
            executableHelper = reader.path
        }
        let input = try JSONEncoder().encode(instrumented)
        let timeoutSeconds = timeout(for: instrumented)
        let token = UUID()
        let managed = ManagedProcess()
        register(managed, token: token)
        defer { unregister(token: token) }
        let startedAt = Date()
        diagnostics.record(
            "control.helper.started",
            component: "control-client",
            operationId: operationId,
            outcome: "started",
            attributes: ["command": command]
        )
        do {
            let output = try await Self.runProcess(
                nodePath: nodePath,
                helperPath: executableHelper,
                configPath: configPath,
                input: input,
                timeoutSeconds: timeoutSeconds,
                managed: managed
            )
            let envelope: ControlEnvelope
            do {
                envelope = try JSONDecoder().decode(ControlEnvelope.self, from: output)
            } catch {
                let text = String(data: output.prefix(2_000), encoding: .utf8) ?? "非 UTF-8 输出"
                throw ControlClientError.malformedResponse("控制助手响应无效：\(text)")
            }
            guard envelope.ok, let data = envelope.data else {
                throw ControlClientError.operationFailed(envelope.error?.message ?? "控制操作失败")
            }
            diagnostics.record(
                "control.helper.completed",
                component: "control-client",
                operationId: operationId,
                outcome: "succeeded",
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000),
                attributes: ["command": command]
            )
            return data
        } catch {
            // The process and its timeout task can report cancellation in either order.
            let cancelled = ControlClientError.isCancellation(error)
            let outcome: String
            if case ControlClientError.timedOut = error { outcome = "timed_out" }
            else { outcome = cancelled ? "cancelled" : "failed" }
            diagnostics.record(
                cancelled ? "control.helper.cancelled" : "control.helper.failed",
                level: cancelled ? .info : .error,
                component: "control-client",
                operationId: operationId,
                outcome: outcome,
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000),
                attributes: cancelled ? ["command": command] : ["command": command, "error": error.localizedDescription]
            )
            throw error
        }
    }

    private func timeout(for request: JSONValue) -> Int {
        if let timeoutOverride { return max(1, timeoutOverride) }
        switch request.value(at: ["command"])?.stringValue {
        case "inventory", "preview", "doctor", "diagnosticsAnalyze", "diagnosticsExport", "modelCatalog", "memberAccess": return 180
        case "apply", "rollback": return 600
        default: return 60
        }
    }

    private func register(_ process: ManagedProcess, token: UUID) {
        processLock.lock()
        activeProcesses[token] = process
        processLock.unlock()
    }

    private func unregister(token: UUID) {
        processLock.lock()
        activeProcesses.removeValue(forKey: token)
        processLock.unlock()
    }

    private static func runProcess(
        nodePath: String,
        helperPath: String,
        configPath: String,
        input: Data,
        timeoutSeconds: Int,
        managed: ManagedProcess
    ) async throws -> Data {
        try await withThrowingTaskGroup(of: Data.self) { group in
            group.addTask {
                try await executeProcess(
                    nodePath: nodePath,
                    helperPath: helperPath,
                    configPath: configPath,
                    input: input,
                    managed: managed
                )
            }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeoutSeconds) * 1_000_000_000)
                managed.stop(.timedOut(timeoutSeconds))
                throw ControlClientError.timedOut(timeoutSeconds)
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else {
                throw ControlClientError.processFailed("本地控制助手没有返回结果")
            }
            return result
        }
    }

    private static func executeProcess(
        nodePath: String,
        helperPath: String,
        configPath: String,
        input: Data,
        managed: ManagedProcess
    ) async throws -> Data {
        let process = Process()
        let stdout = Pipe()
        let stderr = Pipe()
        let stdin = Pipe()
        let nodeDirectory = URL(fileURLWithPath: nodePath).deletingLastPathComponent().path
        let inheritedPaths = ProcessInfo.processInfo.environment["PATH"]?.split(separator: ":").map(String.init) ?? []
        var seenPaths = Set<String>()
        let searchPath = ([
            nodeDirectory,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] + inheritedPaths).filter { !$0.isEmpty && seenPaths.insert($0).inserted }.joined(separator: ":")
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = [
            "PATH=\(searchPath)",
            nodePath,
            "--disable-warning=ExperimentalWarning",
            helperPath,
            "--config",
            configPath,
        ]
        process.standardOutput = stdout
        process.standardError = stderr
        process.standardInput = stdin
        managed.attach(process)

        if let reason = managed.currentStopReason() { throw error(for: reason) }
        do {
            try process.run()
        } catch {
            throw ControlClientError.processFailed("无法启动本地控制助手：\(error.localizedDescription)")
        }
        managed.terminateIfRequested()

        return try await withTaskCancellationHandler {
            do {
                try stdin.fileHandleForWriting.write(contentsOf: input)
                try stdin.fileHandleForWriting.close()
            } catch {
                if let reason = managed.currentStopReason() { throw Self.error(for: reason) }
                throw error
            }

            async let outputData = readAll(stdout.fileHandleForReading)
            async let errorData = readAll(stderr.fileHandleForReading)
            process.waitUntilExit()
            let (output, errors) = try await (outputData, errorData)
            if let reason = managed.currentStopReason() { throw Self.error(for: reason) }
            if output.isEmpty {
                let message = String(data: errors.prefix(2_000), encoding: .utf8) ?? "控制助手没有返回数据"
                throw ControlClientError.processFailed(message)
            }
            return output
        } onCancel: {
            managed.stop(.cancelled)
        }
    }

    private static func error(for reason: ManagedProcess.StopReason) -> ControlClientError {
        switch reason {
        case .cancelled: return .cancelled
        case .timedOut(let seconds): return .timedOut(seconds)
        }
    }

    private static func readAll(_ handle: FileHandle) async throws -> Data {
        try await Task.detached { try handle.readToEnd() ?? Data() }.value
    }
}

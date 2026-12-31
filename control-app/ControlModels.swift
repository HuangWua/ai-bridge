import Foundation

enum BridgeDateTimeFormat {
    static func localShort(_ value: String, timeZone: TimeZone = .current) -> String {
        guard let date = parseISO8601(value) else {
            return String(value.replacingOccurrences(of: "T", with: " ").prefix(16))
        }
        return localShort(date, timeZone: timeZone)
    }

    static func localShort(_ date: Date, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = timeZone
        formatter.dateFormat = "MM/dd HH:mm"
        return formatter.string(from: date)
    }

    private static func parseISO8601(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: value) { return date }

        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: value)
    }
}

struct MemberUsage: Codable, Sendable {
    let enabled: Bool
    let users: Int
    let total: Int
    let active: Int
    let queued: Int
    var maxConcurrentUsers: Int? = nil
}

struct RuntimeTaskSummary: Codable, Sendable {
    let totalTasks: Int
    let queuedTasks: Int
    let activeTasks: Int
    let pendingOutbox: Int
    let waitingInput: Int
}

struct RuntimeInputBatchSummary: Codable, Sendable {
    let enabled: Bool
    let quietWindowMs: Int
    let hardWindowMs: Int
    let mediaWaitMs: Int
    let maxItems: Int
    let open: Int
    let waitingMedia: Int
    let sealed: Int
    let failedLast24Hours: Int
    let interruptedLast24Hours: Int
    let healthIssues: Int
}

struct RuntimeMessageOutputSummary: Codable, Sendable {
    let fileAckTimeoutMs: Int
    let activeFileAckTimeoutMs: Int?
    let activeFileAckAdapter: String?
    let followUpTtlMs: Int
    let streamMaxLifetimeMs: Int
    let inlineMaxBytes: Int
    var activeStreamMaxLifetimeMs: Int? = nil
    var activeInlineMaxBytes: Int? = nil
}

struct RuntimeStatus: Codable, Sendable {
    var codexRuntime: RuntimeCodexIdentity? = nil
    let running: Bool
    let ready: Bool
    let pid: Int?
    let startedAt: String?
    let readyAt: String?
    let runtimeVersion: String?
    let configRevision: Int
    let defaultModel: String?
    let defaultReasoningEffort: String?
    let wecomEnabled: Bool
    let proactiveSend: Bool?
    var members: MemberUsage? = nil
    let tasks: RuntimeTaskSummary
    let inputBatches: RuntimeInputBatchSummary
    var messageOutput: RuntimeMessageOutputSummary? = nil

    var proactiveSendEnabled: Bool { proactiveSend == true }
}

struct RuntimeCodexIdentity: Codable, Sendable {
    let actualCliVersion: String?
    var previousVersion: String? = nil
    var rollbackDigest: String? = nil
}

struct ServiceStartupProgress: Codable, Sendable {
    let attemptId: String
    let phase: String
    let startedAt: String
    let phaseStartedAt: String

    var label: String {
        switch phase {
        case "module-loading", "configuration": return "正在加载启动配置"
        case "runtime-validation", "build-validation", "codex-identity": return "正在校验运行文件"
        case "database-recovery": return "正在恢复本地状态"
        case "private-chat": return "正在核对私聊设置"
        case "codex-connect": return "正在连接 Codex"
        case "commit-wait": return "正在确认安装状态"
        case "wecom-connect": return "正在连接企业微信"
        case "ready": return "启动检查完成"
        case "failed": return "启动失败，请查看诊断"
        default: return "正在准备服务"
        }
    }
}

struct ServiceStatus: Codable, Sendable {
    var maintenanceSnapshot: RuntimeMaintenanceSnapshot? = nil
    var lifecycle: String? = nil
    var startup: ServiceStartupProgress? = nil
    var actionOutcome: String? = nil
    let launchAgentInstalled: Bool
    let launchAgentLoaded: Bool
    let loginAutoStartEnabled: Bool?
    let runtime: RuntimeStatus

    var isStarting: Bool {
        !runtime.ready && (lifecycle == "STARTING" || (runtime.running && lifecycle == nil) || actionOutcome == "SUBMITTED")
    }
    var title: String {
        if runtime.ready { return "Bridge 服务已就绪" }
        if lifecycle == "RECOVERY_REQUIRED" { return "Bridge 需要恢复检查" }
        if lifecycle == "UNKNOWN" { return "Bridge 状态待确认" }
        if lifecycle == "FAILED" { return "Bridge 启动失败" }
        return isStarting ? "Bridge 正在启动" : "Bridge 当前未运行"
    }
    var startupDescription: String? {
        guard isStarting else { return nil }
        let phase = startup?.label ?? "正在加载服务，等待启动回执"
        guard let value = startup?.startedAt else { return phase }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = formatter.date(from: value) else { return phase }
        let seconds = max(0, Int(Date().timeIntervalSince(date)))
        return "\(phase) · 已等待 \(seconds) 秒" + (seconds >= 120 ? "，耗时较长，可查看诊断" : "")
    }
}

struct SessionThreadContextSnapshot: Codable, Identifiable, Sendable {
    let id: String
    let generation: Int
    let threadId: String
    let state: String
    let subscriptionState: String
    let initialCwd: String
    let lastCwd: String
    let runtimeDigest: String
    let supersedeReason: String?
    let createdAt: String
    let lastUsedAt: String
    let releasedAt: String?
    let endedAt: String?
}

struct SessionWorkspaceContextSnapshot: Codable, Identifiable, Sendable {
    let id: String
    let projectAlias: String
    let path: String
    let baseCommit: String
    let state: String
    let scope: String
    let dirtyState: String
    let creatorTaskId: String?
    let lastTaskId: String?
    let lastPatchArtifactId: String?
    let sourceDirtyAtCreate: Bool
    let createdAt: String
    let updatedAt: String
    let closedAt: String?
    let cleanupReason: String?
}

struct SessionTaskContextSnapshot: Codable, Sendable {
    let total: Int
    let queued: Int
    let active: Int
    let needsAttention: Int
    let latestTaskId: String?
    let latestStatus: String?
    let latestMode: String?
    let latestPhase: String?
    let latestAt: String?
}

struct SessionAttachmentContextSnapshot: Codable, Sendable {
    let available: Int
    let selected: Int
    let referenced: Int
    let receiving: Int
    let failedReceipts: Int
    let expiredFiles: Int
}

struct SessionContextSummary: Codable, Identifiable, Sendable {
    let id: String
    let senderRef: String
    let channelRef: String
    let projectAlias: String
    let projectDisplayName: String
    let sessionAlias: String
    let lifecycleState: String?
    let archivedAt: String?
    let archiveErrorKind: String?
    let archiveOperationId: String?
    let archiveBlockers: [String]?
    let isCurrentSelection: Bool
    let selectionConflict: Bool?
    let selectionSource: String?
    let selectedModel: String?
    let selectedReasoningEffort: String?
    let selectedSkill: String?
    let selectedSkillPluginId: String?
    let createdAt: String
    let updatedAt: String
    let currentThread: SessionThreadContextSnapshot?
    let threadHistory: [SessionThreadContextSnapshot]
    let currentWorkspace: SessionWorkspaceContextSnapshot?
    let workspaceHistory: [SessionWorkspaceContextSnapshot]
    let nextExecutionLocation: String?
    let attachments: SessionAttachmentContextSnapshot
    let tasks: SessionTaskContextSnapshot
}

struct SessionContextSnapshot: Codable, Sendable {
    let capturedAt: String
    let sessions: [SessionContextSummary]
}

struct ControlSnapshot: Codable, Sendable {
    var runtimeManagement: RuntimeManagementCapability? = nil
    var maintenanceSnapshot: RuntimeMaintenanceSnapshot? = nil
    let config: JSONValue
    let digest: String
    let service: ServiceStatus
    let contexts: SessionContextSnapshot?
    let canApply: Bool

    var configurationBlocker: String? {
        guard !canApply else { return nil }
        let reasons = Set(maintenanceSnapshot?.blockers ?? [])
        if reasons.contains("STATE_NOT_INSPECTABLE") { return "暂时无法核对服务状态，请稍后同步。" }
        let tasks = service.runtime.tasks
        if tasks.activeTasks > 0 || tasks.queuedTasks > 0 {
            return "正在处理 \(tasks.activeTasks) 个任务，排队 \(tasks.queuedTasks) 个。请等任务结束后再应用。"
        }
        if !reasons.isDisjoint(with: ["receivingAttachments", "waitingAttachmentSnapshots"]) {
            return "正在接收或校验附件，请稍后再应用。"
        }
        if !reasons.isDisjoint(with: ["deliveries", "outbox"]) {
            return "有发送或交付结果待核对，请查看“会话与存储”。"
        }
        if !reasons.isDisjoint(with: ["tasks", "batches"]) { return "还有未结束或待核对的任务，请查看“会话与存储”。" }
        if !reasons.isDisjoint(with: ["archives", "resources"]) { return "正在维护会话或工作目录，请稍后再应用。" }
        return "暂不能应用配置，请同步后核对服务状态。"
    }
}

struct ConfigChange: Codable, Identifiable, Sendable {
    let path: String
    let before: JSONValue
    let after: JSONValue
    let risk: String
    var id: String { path }

    var shortensFileRetention: Bool {
        guard path == "/retention/attachmentDays" || path == "/retention/artifactDays",
              let old = before.intValue, let new = after.intValue else { return false }
        return new < old
    }
}

struct ConfigPreview: Codable, Sendable {
    let currentRevision: Int
    let nextRevision: Int
    let currentDigest: String
    let candidateDigest: String
    let candidate: JSONValue
    let changes: [ConfigChange]
    let changeDigest: String
    let configurationWarnings: [String]?
    let inventoryWarnings: [String]
}

struct ConfigApplyResult: Codable, Sendable {
    let currentRevision: Int
    let nextRevision: Int
    let currentDigest: String
    let candidateDigest: String
    let candidate: JSONValue
    let changes: [ConfigChange]
    let changeDigest: String
    let configurationWarnings: [String]?
    let inventoryWarnings: [String]
    let applied: Bool
    let serviceRestarted: Bool
    let backupFile: String?
}

struct ConfigHistoryEntry: Codable, Identifiable, Sendable {
    let revision: Int
    let updatedAt: String?
    let digest: String
    let createdAt: String
    let fileName: String
    var id: String { fileName }
}

enum SharingKind: String, Codable, CaseIterable, Sendable {
    case skills, tools
    var title: String { self == .skills ? "技能" : "工具与插件" }
    var path: [String] { ["members", "sharing", rawValue] }

    func selections(_ config: JSONValue?) -> [String: String] {
        config?.value(at: path)?.objectValue?.compactMapValues(\.stringValue) ?? [:]
    }
}

struct SharingItem: Codable, Identifiable, Equatable, Sendable {
    let kind: SharingKind
    let key: String
    let name: String
    let source: String
    let pluginId: String?
    let route: String
    let pin: String?
    let requires: [String]
    let status: String
    let selected: Bool
    let verified: Bool
    var review: String? = nil
    var canSelectInBulk: Bool { canSelect && review == nil }
    var id: String { kind.rawValue + ":" + key }
    var canSelect: Bool {
        (route == "native" || kind == .skills && route == "explicit") && pin?.count == 64
            && pin?.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) == true
    }
    var method: String {
        switch route {
        case "native": return kind == .tools ? "原生直连" : "原生"
        case "explicit": return "仅限点名"
        default: return "不可用"
        }
    }
    static func offline(_ key: String, kind: SharingKind) -> Self {
        let parts = key.split(separator: "/", maxSplits: 1)
        return Self(kind: kind, key: key, name: parts.last.map(String.init) ?? key, source: parts.first.map(String.init) ?? key,
                    pluginId: nil, route: "unavailable", pin: nil, requires: [], status: "尚未核对本机来源", selected: true, verified: false)
    }
}

struct CapabilityInventory: Codable, Sendable {
    let capturedAt: String
    let sourceRevision: Int
    let sourceDigest: String
    let items: [SharingItem]
    let warnings: [String]
    var notes: [String]? = nil
    struct RootIssue: Codable, Sendable {
        let index: Int
        let reason: String
    }
    var rootIssues: [RootIssue]? = nil

    // Only reflect the user's draft. Applying it still requires a fresh service check.
    func missingDependencies(in draft: JSONValue?) -> [String: [String]] {
        let selected = SharingKind.tools.selections(draft)
        let tools = Set(items.lazy.filter { $0.kind == .tools && $0.canSelect && selected[$0.key] == $0.pin }.map(\.key))
        var missing: [String: [String]] = [:]
        for item in items where item.kind == .skills && !item.requires.isEmpty {
            let absent = item.requires.filter { key in !tools.contains { $0.hasPrefix(key + "/") } }
            if !absent.isEmpty { missing[item.id] = absent }
        }
        return missing
    }
}

struct MemberAccess: Decodable, Sendable {
    let checkedAt: String
    let unavailable: [String]
    let tools: [String]
    let skills: [String]
    struct Call: Decodable, Identifiable, Sendable {
        let key: String
        let at: String
        let completed: Bool
        var id: String { key }
    }
    let calls: [Call]
}

struct DoctorCheck: Codable, Identifiable, Sendable {
    let name: String
    let ok: Bool
    let detail: String
    let required: Bool
    var id: String { name }
}

struct InputBatchIssueCounts: Codable, Sendable {
    let openOverdue: Int
    let mediaOverdue: Int
    let sealedStale: Int
    let taskLinkMissing: Int
    let taskLinkDuplicate: Int
    let taskStatusMismatch: Int
    let inboundMultiBatch: Int

    enum CodingKeys: String, CodingKey {
        case openOverdue = "OPEN_OVERDUE"
        case mediaOverdue = "MEDIA_OVERDUE"
        case sealedStale = "SEALED_STALE"
        case taskLinkMissing = "TASK_LINK_MISSING"
        case taskLinkDuplicate = "TASK_LINK_DUPLICATE"
        case taskStatusMismatch = "TASK_STATUS_MISMATCH"
        case inboundMultiBatch = "INBOUND_MULTI_BATCH"
    }
}

struct InputBatchDiagnosticSummary: Codable, Sendable {
    let open: Int
    let waitingMedia: Int
    let sealed: Int
    let failedLast24Hours: Int
    let interruptedLast24Hours: Int
    let healthIssues: Int
}

struct InputBatchDiagnosticEntry: Codable, Identifiable, Sendable {
    let batchRef: String
    let scopeRef: String
    let status: String
    let eventCount: Int
    let textPartCount: Int
    let attachmentCount: Int
    let ageMs: Int
    let statusAgeMs: Int
    let sealReason: String?
    let terminalReason: String?
    let taskLinkCount: Int
    let issues: [String]

    var id: String { batchRef }
}

struct InputBatchDiagnosticsSnapshot: Codable, Sendable {
    let capturedAt: String
    let summary: InputBatchDiagnosticSummary
    let healthy: Bool
    let issueCounts: InputBatchIssueCounts
    let entries: [InputBatchDiagnosticEntry]
}

struct DiagnosticSourceHealth: Codable, Identifiable, Sendable {
    let source: String
    let files: Int
    let bytes: Int
    let lastEventAt: String?
    let malformedLines: Int
    var id: String { source }
}

struct DiagnosticHealth: Codable, Sendable {
    let capturedAt: String
    let state: String
    let logRoot: String
    let totalBytes: Int
    let retentionDays: Int
    let maxFileMiB: Int
    let maxTotalMiB: Int
    let enhancedUntil: String?
    let sources: [DiagnosticSourceHealth]
    let warnings: [String]
}

struct DiagnosticFinding: Codable, Identifiable, Sendable {
    let id: String
    let severity: String
    let title: String
    let evidence: String
    let recommendation: String
    let count: Int
    let firstAt: String?
    let lastAt: String?
}

struct DiagnosticAnalysis: Codable, Sendable {
    let generatedAt: String
    let windowMinutes: Int
    let taskId: String?
    let eventsRead: Int
    let malformedLines: Int
    let errors: Int
    let warnings: Int
    let findings: [DiagnosticFinding]
    let summary: String
}

struct DiagnosticBundleResult: Codable, Sendable {
    let bundleId: String
    let createdAt: String
    let filePath: String
    let sizeBytes: Int
    let sha256: String
    let screenshotIncluded: Bool
    let analysis: DiagnosticAnalysis
}

struct DiagnosticEnhancedResult: Codable, Sendable {
    let enhancedUntil: String?
}

struct RuntimeManagementCapability: Codable, Sendable {
    let capabilityVersion: Int
    var cliUpdates: Bool? = nil
    var pendingCli: CodexRuntimeOperation? = nil
}

struct CliUpdatePreview: Codable, Sendable {
    let currentVersion: String
    let latestVersion: String?
    let downloadBytes: Int?
    let updateDigest: String?
    let previousVersion: String?
    let rollbackDigest: String?
    let reason: String?
}
struct RuntimeMaintenanceSnapshot: Codable, Sendable { let idle: Bool; let blockers: [String] }
struct CodexRuntimeOperation: Codable, Identifiable, Sendable {
    let operationId: String
    let kind: String
    let state: String
    let phase: String
    let reason: String?
    var id: String { operationId }
    var isComplete: Bool { state != "QUEUED" && state != "RUNNING" }
    var cliMessage: String {
        if state == "SUCCEEDED" { return kind == "CLI_UPDATE" ? "CLI 已更新，默认模型保持不变。" : "已恢复上一版 CLI，默认模型保持不变。" }
        if !isComplete {
            switch phase {
            case "CLI_DOWNLOADING": return "正在下载官方 CLI…"
            case "CLI_VERIFYING": return "正在核对文件和签名…"
            case "CLI_PROTOCOL": return "正在检查协议兼容性…"
            case "CLI_CATALOG": return "正在核对可用模型和推理强度…"
            case "CLI_SHARING": return "正在用临时私聊核对共享工具和技能…"
            case "CLI_RESUME": return "正在验证更新和回退后能否续接同一会话…"
            case "CLI_SWITCHING": return "正在确认服务状态，后台检查结束后会自动切换…"
            default: return "正在准备 CLI 更新…"
            }
        }
        switch reason {
        case "CLI_BUSY": return "上次切换时服务尚未空闲，已保留原版本。请稍后重试。"
        case "CLI_WARMUP": return "共享工具和技能的后台检查仍未结束，已保留原版本。请稍后重试。"
        case "CLI_MODEL": return "目标版本不支持当前模型或推理强度。请先选择两版都支持的设置并应用。"
        case "CLI_NETWORK", "CLI_DOWNLOAD": return "无法下载官方版本，请检查网络后重试。"
        case "CLI_CATALOG", "CLI_THREAD": return "无法核实账号的模型或只读会话。请确认 Codex 登录状态后重试。"
        case "CLI_SHARING": return "未能确认目标版本保留现有共享能力。请到「共享范围」核对来源后重试。已保留原版本。"
        case "CLI_RESUME": return "测试会话未能正常续接。已保留原版本，用户会话未改动。"
        case "CLI_SPACE": return "安装空间不足，请留出至少 3 GB 可用空间。"
        case "CLI_PROTOCOL": return "目标版本与当前 Bridge 协议不兼容。已保留原版本。"
        case "CLI_STALE": return "服务或版本信息已变化，请同步状态并重新检查。"
        case "CLI_DIGEST", "CLI_SIGNATURE", "CLI_VERSION", "CLI_CHANGED", "CLI_ARCHIVE", "CLI_METADATA":
            return "官方包未通过校验，已保留原版本。"
        default: return "CLI 切换未确认，请同步状态后核对版本。"
        }
    }
}
struct ConsoleModel: Decodable, Identifiable, Sendable {
    struct ServiceTier: Decodable, Sendable {
        let id: String
        let name: String
        let description: String
    }

    let id: String
    let model: String
    let name: String
    let isDefault: Bool
    let efforts: [String]
    let serviceTiers: [ServiceTier]?

    var fastTier: ServiceTier? { serviceTiers?.first { $0.id == "priority" } }

    func matches(_ value: String) -> Bool {
        !value.isEmpty && (id.caseInsensitiveCompare(value) == .orderedSame || model.caseInsensitiveCompare(value) == .orderedSame)
    }
}

struct MemberMetrics: Decodable, Sendable {
    struct Usage: Decodable, Sendable {
        struct User: Decodable, Identifiable, Sendable {
            let senderId: String
            let displayName: String?
            let taskCount: Int
            let turnCount: Int
            let inputTokens: Int
            let cachedInputTokens: Int
            let outputTokens: Int
            let totalTokens: Int
            let incompleteTurnCount: Int?

            var id: String { senderId }

            var displayLabel: String {
                guard let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
                    return senderId
                }
                return name
            }
        }

        let users: [User]
        let recordedSince: String?
        let incompleteTurnCount: Int?
    }

    let completed: Int
    let failed: Int
    let timedOut: Int
    let averageSeconds: Double?
    let usage: Usage?
}

struct CodexQuota: Decodable, Sendable {
    struct Window: Decodable, Identifiable, Sendable {
        let limitId: String
        let limitName: String?
        let window: String
        let usedPercent: Double
        let windowDurationMins: Int?
        let resetsAt: Double?

        var id: String { "\(limitId)/\(window)" }
        var remainingPercent: Double { 100 - min(max(usedPercent, 0), 100) }

        var title: String {
            guard let minutes = windowDurationMins, minutes > 0 else {
                return window == "secondary" ? "第二额度窗口" : "主额度窗口"
            }
            if minutes.isMultiple(of: 1440) { return "\(minutes / 1440) 天额度" }
            if minutes.isMultiple(of: 60) { return "\(minutes / 60) 小时额度" }
            return "\(minutes) 分钟额度"
        }
    }

    let fetchedAt: String
    let windows: [Window]
}

/// Aggregate only. The control protocol never accepts an arbitrary account or file path.
struct PrivateChatSummary: Codable, Sendable {
    struct Counts: Codable, Sendable {
        let total, active, queued, failed, succeeded, cancelled, needsAttention: Int
        let waiting: Int
        let averageSeconds: Double?
        var unfinished: Int { active + queued + waiting }
    }

    struct Files: Codable, Sendable {
        let count: Int
        let bytes, expired: Int?
        let nextExpiryAt: String?
    }

    struct SentFile: Codable, Identifiable, Sendable {
        let id, kind: String
        let bytes: Int
        let status, receipt: String?
        let attempts: Int
        let stage: String?
        let durationMs, waitMs, elapsedMs: Int?
        let reviewed, canCollect: Bool

        var stageLabel: String {
            switch stage {
            case "init": return "开始上传"
            case "chunk": return "上传分片"
            case "finish": return "完成上传"
            case "message": return "文件消息"
            default: return "无阶段记录"
            }
        }
    }

    struct Reply: Codable, Identifiable, Sendable {
        let id: String
        let status: String?
        let revision: Int
        let receivedMs, expiresMs: Int?
        let cliVersion: String?
        let textReceipt, delivery: String?
        let files: [SentFile]

        var firstChatGuidance: String {
            switch status {
            case "RECEIVED", "QUEUED", "PREPARING", "RUNNING":
                return "已收到第一条私聊，正在处理。请在企微等待回复，无需重复发送。"
            case "WAITING_INPUT":
                return "机器人需要补充信息。请在原私聊中查看追问并继续回复。"
            case "SUCCEEDED" where textReceipt == "ACKED" && delivery == "DELIVERED":
                return "企微已确认发送第一条答复。请在原私聊核对实际回复，再追问一句。"
            case "SUCCEEDED":
                return "已生成答复。\(receiptSummary)。请核对企微和会话记录，避免重复发送。"
            default:
                return "首条私聊尚未确认完成，请在会话记录中查看处理结果和发送回执。"
            }
        }

        var receiptSummary: String {
            if status == "FAILED" {
                return "失败提示 \(PrivateChatSummary.receiptLabel(textReceipt ?? delivery))"
            }
            let body = "正文 \(PrivateChatSummary.receiptLabel(textReceipt))"
            if delivery == "FAILED" && textReceipt == "ACKED" {
                return "\(body) · 文件未全部送达"
            }
            return "\(body) · 整体交付 \(PrivateChatSummary.receiptLabel(delivery))"
        }
    }

    static func receiptLabel(_ value: String?) -> String {
        switch value {
        case "SENDING": return "发送中"
        case "PENDING": return "等待发送"
        case "ACKED", "DELIVERED": return "企微已确认发送"
        case "REJECTED": return "企微已拒绝"
        case "UNCERTAIN": return "待核对"
        case "NOT_SENT", "FAILED": return "未发出"
        case "NOT_STARTED": return "尚未发送"
        default: return "暂无回执"
        }
    }

    struct Row: Codable, Identifiable, Sendable {
        let id, ownerRef: String
        var memberLabel: String { "成员 \(ownerRef.prefix(8))" }

        func ownerTitle(_ names: [String: String]) -> String {
            guard let name = names[ownerRef]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty else { return memberLabel }
            return name
        }

        func sessionLabel(_ names: [String: String]) -> String {
            let ref = "会话 \(id.prefix(8))"
            return ownerTitle(names) == memberLabel ? ref : "\(ref) · \(memberLabel)"
        }

        let lastActivityAt, latestStatus: String?
        let tasks: Counts
        let attachments, artifacts: Files

        let recent: [Reply]
        var statusLabel: String { Self.label(latestStatus, empty: tasks.total == 0) }
        static func label(_ status: String?, empty: Bool = false) -> String {
            switch status {
            case "RECEIVED": return "已接收"
            case "RUNNING": return "正在回复"
            case "PREPARING": return "准备中"
            case "WAITING_INPUT": return "等待补充"
            case "CANCEL_REQUESTED": return "取消中"
            case "CANCELLED": return "已取消"
            case "SUCCEEDED": return "已生成答复"
            case "FAILED": return "失败"
            case "QUEUED": return "排队中"
            case "INTERRUPTED": return "已中断"
            case "NEEDS_RECONCILIATION": return "待核对"
            default: return empty ? "暂无对话" : "状态未知"
            }
        }
    }

    let fetchedAt: String
    let enabled: Bool
    let page, pageSize, totalSessions, totalUsers: Int
    let tasks: Counts
    let attachments, artifacts: Files
    let sessions: [Row]
}

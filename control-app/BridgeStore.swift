import AppKit
import Combine
import Foundation

enum StoreNoticeTone: Sendable {
    case success
    case info
    case warning
}

struct StoreNotice: Sendable {
    let tone: StoreNoticeTone
    let message: String
}

enum InputBatchConfigurationField: String, Sendable {
    case quietWindow
    case hardWindow
    case mediaWait
    case maxItems
}

struct InputBatchConfigurationIssue: Identifiable, Sendable {
    let field: InputBatchConfigurationField
    let message: String

    var id: String { "\(field.rawValue):\(message)" }
}

enum MessageOutputConfigurationField: String, Sendable {
    case fileAcknowledgement
    case inlineLimit
    case streamWindow
    case followUp
}

struct MessageOutputConfigurationIssue: Identifiable, Sendable {
    let field: MessageOutputConfigurationField
    let message: String

    var id: String { "\(field.rawValue):\(message)" }
}

enum ControlOperation: Sendable {
    case readingRuntime
    case managingRuntime
    case synchronizing
    case scanning
    case previewing
    case applying
    case rollingBack
    case controllingService
    case diagnosing
    case readingInputBatches
    case readingDiagnostics
    case analyzingDiagnostics
    case exportingDiagnostics
    case changingDiagnostics

    var title: String {
        switch self {
        case .readingRuntime: return "正在检查 CLI 更新…"
        case .managingRuntime: return "正在切换 CLI…"
        case .synchronizing: return "正在同步状态…"
        case .scanning: return "正在扫描本机能力…"
        case .previewing: return "正在生成变更预览…"
        case .applying: return "正在应用并验证配置…"
        case .rollingBack: return "正在恢复历史修订…"
        case .controllingService: return "正在更新服务状态…"
        case .diagnosing: return "正在运行上线检查…"
        case .readingInputBatches: return "正在读取输入批次诊断…"
        case .readingDiagnostics: return "正在读取诊断状态…"
        case .analyzingDiagnostics: return "正在分析最近事件…"
        case .exportingDiagnostics: return "正在生成脱敏诊断包…"
        case .changingDiagnostics: return "正在切换增强诊断…"
        }
    }

    var eventName: String {
        switch self {
        case .readingRuntime: return "runtime-status"
        case .managingRuntime: return "runtime-management"
        case .synchronizing: return "sync"
        case .scanning: return "capability-scan"
        case .previewing: return "config-preview"
        case .applying: return "config-apply"
        case .rollingBack: return "config-rollback"
        case .controllingService: return "service-control"
        case .diagnosing: return "release-check"
        case .readingInputBatches: return "input-batch-diagnostics"
        case .readingDiagnostics: return "diagnostics-status"
        case .analyzingDiagnostics: return "diagnostics-analyze"
        case .exportingDiagnostics: return "diagnostics-export"
        case .changingDiagnostics: return "diagnostics-enhanced"
        }
    }

    var isPageRead: Bool {
        switch self {
        case .synchronizing, .readingRuntime, .readingInputBatches, .readingDiagnostics: return true
        default: return false
        }
    }

    var cancellable: Bool {
        switch self {
        case .readingRuntime, .synchronizing, .scanning, .previewing, .diagnosing, .readingInputBatches, .readingDiagnostics, .analyzingDiagnostics, .exportingDiagnostics: return true
        case .managingRuntime, .applying, .rollingBack, .controllingService, .changingDiagnostics: return false
        }
    }
}

@MainActor
final class BridgeStore: ObservableObject {
    @Published private(set) var codexRuntimeOperation: CodexRuntimeOperation?
    @Published private(set) var runtimePollingError: String?
    @Published private(set) var cliUpdatePreview: CliUpdatePreview?
    @Published private(set) var checkingCli = false
    @Published private(set) var snapshot: ControlSnapshot? {
        didSet {
            if oldValue?.digest != snapshot?.digest ||
                oldValue?.service.runtime.codexRuntime?.actualCliVersion != snapshot?.service.runtime.codexRuntime?.actualCliVersion {
                cliUpdatePreview = nil
            }
        }
    }
    @Published private(set) var draft: JSONValue? {
        didSet { invalidateSharingEdits() }
    }
    @Published private(set) var inventory: CapabilityInventory? {
        didSet { invalidateSharingEdits() }
    }
    @Published private(set) var inventoryRefreshing = false
    @Published private(set) var inventoryRefreshWarning: String?
    @Published private(set) var preview: ConfigPreview?
    @Published private(set) var history: [ConfigHistoryEntry] = []
    @Published private(set) var doctorChecks: [DoctorCheck] = []
    @Published private(set) var fileEnvironment: FileEnvironment?
    @Published private(set) var inputBatchDiagnostics: InputBatchDiagnosticsSnapshot?
    @Published private(set) var inputBatchDiagnosticsError: String?
    @Published private(set) var diagnosticHealth: DiagnosticHealth?
    @Published private(set) var diagnosticAnalysis: DiagnosticAnalysis?
    @Published private(set) var lastDiagnosticBundle: DiagnosticBundleResult?
    @Published private(set) var draftConflict = false
    @Published private(set) var activeOperation: ControlOperation?
    @Published private(set) var notice: StoreNotice?
    @Published private(set) var lastApplyResult: ConfigApplyResult?
    @Published var selectedSessionContextId: String?
    @Published var errorMessage: String?

    @Published private(set) var serviceObservationMessage: String?
    private var serviceStatusGeneration = 0
    private var runtimePollTask: Task<Void, Never>?
    private let client: (any ControlRequesting)?
    private let diagnostics: AppDiagnosticLogger
    private var draftBaseConfig: JSONValue?
    private var draftBaseDigest: String?
    private var draftBaseRevision: Int?
    // Only explicit confirmations from the current draft go to preview/apply.
    private var reviewedTools: [String: String] = [:]
    private(set) var sharingGeneration = 0
    private(set) var lastSharingAddition: [SharingItem] = []
    private var reviewedToolPins: JSONValue { .array(reviewedTools.values.sorted().map(JSONValue.string)) }
    private var inventoryContext: JSONValue?
    private var diagnosticOperationId: String?
    private var inventoryRefreshTask: Task<Void, Never>?
    private var inventoryRefreshId: UUID?
    private(set) var hasScannedInventory = false

    init(
        client: (any ControlRequesting)? = try? ControlClient.bundled(),
        diagnostics: AppDiagnosticLogger = .shared
    ) {
        self.client = client
        self.diagnostics = diagnostics
        if client == nil {
            errorMessage = "控制台安装信息不完整，请通过 desktop:install 重新安装。"
        }
    }

    var hasChanges: Bool {
        guard let draftBaseConfig, let draft else { return false }
        return draftBaseConfig != draft
    }

    var draftChangeCount: Int {
        draftChangePaths.count
    }

    var sharingChanges: (total: Int, added: Int, removed: Int, updated: Int, other: Int) {
        let paths = draftChangePaths
        var result = (total: paths.count, added: 0, removed: 0, updated: 0, other: 0)
        for path in paths {
            if !path.starts(with: ["members", "sharing"]) { result.other += 1 }
            else if path.count != 4 || SharingKind(rawValue: path[2]) == nil { result.updated += 1 }
            else if draftBaseConfig?.value(at: path) == nil { result.added += 1 }
            else if draft?.value(at: path) == nil { result.removed += 1 }
            else { result.updated += 1 }
        }
        return result
    }

    var messageDesignChangeCount: Int {
        draftChangePaths.filter(Self.isMessageDesignPath).count
    }

    var nonMessageDesignChangeCount: Int {
        max(0, draftChangeCount - messageDesignChangeCount)
    }

    var canApplyMessageDesign: Bool {
        messageDesignChangeCount > 0
            && nonMessageDesignChangeCount == 0
            && inputBatchConfigurationIssues.isEmpty
            && messageOutputConfigurationIssues.isEmpty
            && !draftConflict
            && snapshot?.canApply == true
            && !isBusy
    }

    var canApply: Bool {
        hasChanges
            && inputBatchConfigurationIssues.isEmpty
            && messageOutputConfigurationIssues.isEmpty
            && !draftConflict
            && snapshot?.canApply == true
            && preview?.changes.isEmpty == false
            && !isBusy
    }

    var isBusy: Bool { activeOperation != nil }
    var revision: Int { snapshot?.config.value(at: ["revision"])?.intValue ?? snapshot?.service.runtime.configRevision ?? 0 }
    var inventoryIsCurrent: Bool {
        guard inventory != nil, let inventoryContext, let draft else { return false }
        return inventoryContext == discoveryContext(for: draft)
    }

    var inputBatchConfigurationIssues: [InputBatchConfigurationIssue] {
        let quietWindow = intValue(["inputBatch", "quietWindowMs"], fallback: 2_000)
        let hardWindow = intValue(["inputBatch", "hardWindowMs"], fallback: 20_000)
        let mediaWait = intValue(["inputBatch", "mediaWaitMs"], fallback: 30_000)
        let maxItems = intValue(["inputBatch", "maxItems"], fallback: 20)
        var issues: [InputBatchConfigurationIssue] = []
        if !(1_000...10_000).contains(quietWindow) {
            issues.append(.init(field: .quietWindow, message: "静默等待必须在 1–10 秒之间。"))
        }
        if !(5_000...60_000).contains(hardWindow) {
            issues.append(.init(field: .hardWindow, message: "最长收集必须在 5–60 秒之间。"))
        }
        if !(1_000...120_000).contains(mediaWait) {
            issues.append(.init(field: .mediaWait, message: "附件处理等待必须在 1–120 秒之间。"))
        }
        if !(2...50).contains(maxItems) {
            issues.append(.init(field: .maxItems, message: "最大消息数必须在 2–50 条之间。"))
        }
        if quietWindow >= hardWindow {
            let message = "静默等待必须短于最长收集时间。"
            issues.append(.init(field: .quietWindow, message: message))
            issues.append(.init(field: .hardWindow, message: message))
        }
        return issues
    }

    func inputBatchValidationMessage(for field: InputBatchConfigurationField) -> String? {
        inputBatchConfigurationIssues.first(where: { $0.field == field })?.message
    }

    var messageOutputConfigurationIssues: [MessageOutputConfigurationIssue] {
        let wait = intValue(["wecom", "fileAckTimeoutMs"], fallback: 30_000)
        let followUp = intValue(["limits", "followUpTtlMs"], fallback: 86_400_000)
        let inline = intValue(["wecom", "inlineMaxBytes"], fallback: 20_480)
        let stream = intValue(["wecom", "streamMaxLifetimeMs"], fallback: 300_000)
        var issues: [MessageOutputConfigurationIssue] = []
        if !(4_096...20_480).contains(inline) {
            issues.append(.init(field: .inlineLimit, message: "长正文阈值须在 4,096–20,480 B 之间。"))
        }
        if !(60_000...570_000).contains(stream) || !stream.isMultiple(of: 1_000) {
            issues.append(.init(field: .streamWindow, message: "流式收口时间须为 60–570 的整数秒。"))
        }
        if !(5_000...120_000).contains(wait) || !wait.isMultiple(of: 1_000) {
            issues.append(.init(field: .fileAcknowledgement, message: "文件回执等待须为 5–120 的整数秒。"))
        }
        if !(60_000...604_800_000).contains(followUp) {
            issues.append(.init(field: .followUp, message: "追问有效期须在 1 分钟至 7 天之间。"))
        }
        return issues
    }

    func messageOutputValidationMessage(for field: MessageOutputConfigurationField) -> String? {
        messageOutputConfigurationIssues.first(where: { $0.field == field })?.message
    }

    var sessionContexts: [SessionContextSummary] {
        snapshot?.contexts?.sessions ?? []
    }

    var selectedSessionContext: SessionContextSummary? {
        guard let selectedSessionContextId else { return sessionContexts.first }
        return sessionContexts.first(where: { $0.id == selectedSessionContextId }) ?? sessionContexts.first
    }

    var runtimeManagementAvailable: Bool { snapshot?.runtimeManagement?.capabilityVersion == 1 }
    var cliUpdatesAvailable: Bool { runtimeManagementAvailable && snapshot?.runtimeManagement?.cliUpdates == true }
    var runtimeWorkerBusy: Bool { codexRuntimeOperation?.isComplete == false }
    var rollbackVersion: String? {
        cliUpdatePreview?.previousVersion ?? snapshot?.service.runtime.codexRuntime?.previousVersion
    }
    var rollbackDigest: String? {
        cliUpdatePreview?.rollbackDigest ?? snapshot?.service.runtime.codexRuntime?.rollbackDigest
    }

    func checkCliUpdate() async {
        guard cliUpdatesAvailable, let snapshot, snapshot.service.runtime.ready, !checkingCli, !runtimeWorkerBusy, !isBusy else { return }
        checkingCli = true
        defer { checkingCli = false }
        cliUpdatePreview = nil
        runtimePollingError = nil
        codexRuntimeOperation = nil
        await perform(.readingRuntime) {
            let preview = try await self.readPage(.request("runtimeCheckCli", fields: [
                "operationId": .string(UUID().uuidString.lowercased()),
                "expectedRevision": .number(Double(self.revision)), "expectedDigest": .string(snapshot.digest)
            ]), as: CliUpdatePreview.self)
            if self.snapshot?.digest == snapshot.digest,
               self.snapshot?.service.runtime.codexRuntime?.actualCliVersion.map({ $0 == preview.currentVersion }) ?? true {
                self.cliUpdatePreview = preview
            }
        }
    }

    func installCliUpdate(restore: Bool, confirmedDigest: String) async {
        guard let snapshot, cliUpdatesAvailable, snapshot.service.runtime.ready, !isBusy, !runtimeWorkerBusy,
              !checkingCli, !hasChanges, (restore ? rollbackDigest : cliUpdatePreview?.updateDigest) == confirmedDigest else { return }
        let command = restore ? "runtimeRestoreCli" : "runtimeUpdateCli"
        await perform(.managingRuntime) {
            let fields: [String: JSONValue] = [
                "confirmedPreviewDigest": .string(confirmedDigest), "operationId": .string(UUID().uuidString.lowercased()),
                "expectedRevision": .number(Double(self.revision)), "expectedDigest": .string(snapshot.digest)
            ]
            let operation = try await self.call(.request(command, fields: fields), as: CodexRuntimeOperation.self)
            self.codexRuntimeOperation = operation
            self.cliUpdatePreview = nil
            self.runtimePollingError = nil
            self.pollRuntimeOperation(operation.operationId)
        }
    }
    private func pollRuntimeOperation(_ operationId: String) {
        runtimePollTask?.cancel()
        runtimePollTask = Task { [weak self] in
            // Polling is bounded; a worker survives view/helper closure and can be reattached by refreshing.
            for _ in 0..<300 {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                guard let self, !Task.isCancelled else { return }
                do {
                    let operation = try await self.call(.request("runtimeOperationStatus", fields: ["targetOperationId": .string(operationId)]), as: CodexRuntimeOperation.self)
                    guard !Task.isCancelled, operation.operationId == operationId else { return }
                    self.codexRuntimeOperation = operation
                    self.runtimePollingError = nil
                    if operation.isComplete {
                        if operation.state == "SUCCEEDED" {
                            if self.isBusy {
                                for await current in self.$activeOperation.values {
                                    if current == nil { break }
                                }
                            }
                            try await self.refreshReadyStatus()
                        }
                        return
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    self.runtimePollingError = "进度读取中断，请同步状态确认当前版本。"
                    return
                }
            }
            self?.runtimePollingError = "暂未收到结果，请同步状态确认当前版本。"
        }
    }

    func refresh() async {
        await perform(.synchronizing) {
            self.serviceStatusGeneration += 1
            let (fresh, history) = try await self.loadSnapshotAndHistory()
            try Task.checkCancellation()
            let hadDraft = self.draft != nil
            let hadChanges = self.hasChanges
            let previousDigest = self.snapshot?.digest

            if previousDigest != fresh.digest || self.snapshot?.service.runtime.codexRuntime?.actualCliVersion != fresh.service.runtime.codexRuntime?.actualCliVersion {
                self.cliUpdatePreview = nil
            }
            self.snapshot = fresh
            self.history = history
            if let pending = fresh.runtimeManagement?.pendingCli, !pending.isComplete,
               self.codexRuntimeOperation?.operationId != pending.operationId || self.runtimePollingError != nil {
                self.cliUpdatePreview = nil
                self.runtimePollingError = nil
                self.codexRuntimeOperation = pending
                self.pollRuntimeOperation(pending.operationId)
            } else if fresh.runtimeManagement?.pendingCli == nil &&
                        (self.runtimePollingError != nil || self.codexRuntimeOperation?.reason == "CLI_BUSY" ||
                         self.codexRuntimeOperation?.reason == "CLI_WARMUP") {
                self.runtimePollTask?.cancel()
                self.codexRuntimeOperation = nil
                self.runtimePollingError = nil
            }
            if !hadDraft || !hadChanges {
                self.adopt(fresh)
                if previousDigest != nil, previousDigest != fresh.digest {
                    self.invalidateInventory()
                }
                self.notice = StoreNotice(tone: .success, message: "状态已同步，当前没有未应用草稿。")
            } else if self.draftBaseDigest == fresh.digest {
                self.draftConflict = false
                self.notice = StoreNotice(tone: .info, message: "状态已同步；未应用草稿已安全保留。")
            } else {
                self.draftConflict = true
                self.preview = nil
                self.invalidateInventory()
                self.notice = StoreNotice(
                    tone: .warning,
                    message: "正式配置已在其他位置更新，当前草稿已保留但暂不能应用。请检查后选择放弃草稿或重新配置。"
                )
                self.diagnostics.record(
                    "app.sync.draft-conflict",
                    level: .warn,
                    component: "bridge-store",
                    operationId: self.diagnosticOperationId,
                    outcome: "discarded",
                    attributes: ["revision": String(fresh.service.runtime.configRevision)]
                )
            }
            self.reselectSessionContext()
        }
    }

    func refreshInventory() async {
        guard let draft, let baseRevision = draftBaseRevision, let baseDigest = draftBaseDigest else { return }
        guard !draftConflict else {
            errorMessage = "正式配置已变化，请先处理草稿冲突再扫描本机能力。"
            return
        }
        await perform(.scanning) {
            self.invalidateInventory()
            let context = self.discoveryContext(for: draft)
            let inventory: CapabilityInventory = try await self.readPage(.request("inventory", fields: [
                "expectedRevision": .number(Double(baseRevision)),
                "expectedDigest": .string(baseDigest),
                "draft": draft,
            ]), as: CapabilityInventory.self)
            guard self.draft == draft, self.draftBaseDigest == baseDigest else {
                self.diagnostics.record(
                    "app.capability-scan.result-discarded",
                    level: .warn,
                    component: "bridge-store",
                    operationId: self.diagnosticOperationId,
                    outcome: "discarded"
                )
                throw ControlClientError.operationFailed("扫描期间草稿发生变化，结果已丢弃，请重新扫描。")
            }
            guard inventory.sourceRevision == baseRevision, Set(inventory.items.map(\.id)).count == inventory.items.count else {
                throw ControlClientError.malformedResponse("能力清单来源修订不一致，结果已拒绝。")
            }
            self.inventory = inventory
            self.hasScannedInventory = true
            self.inventoryContext = context
        }
        // Keep the retry and the diagnostic together on the sharing page.
        if inventory == nil, let errorMessage {
            inventoryRefreshWarning = errorMessage
            self.errorMessage = nil
        }
    }

    private func requestPreview(_ proposal: JSONValue, revision: Int, digest: String) async throws -> ConfigPreview {
        let result = try await readPage(.request("preview", fields: [
            "expectedRevision": .number(Double(revision)),
            "expectedDigest": .string(digest),
            "reviewedToolPins": reviewedToolPins,
            "draft": proposal,
        ]), as: ConfigPreview.self)
        guard result.currentRevision == revision, result.currentDigest == digest else {
            throw ControlClientError.malformedResponse("变更预览与草稿基线不一致，请重新同步。")
        }
        return result
    }

    /// Only the unmodified, basic first-use scope has a one-step confirmation.
    var firstChatBlocker: String? {
        guard let snapshot, snapshot.service.runtime.ready, snapshot.service.runtime.wecomEnabled else {
            return "请先在「企微与服务」核对连接并启动服务。"
        }
        if draftConflict || hasChanges { return "有未应用的修改，请先到「变更与回滚」处理草稿。" }
        guard snapshot.digest == draftBaseDigest, revision == draftBaseRevision,
              snapshot.service.runtime.configRevision == revision, draft == snapshot.config,
              snapshot.config.value(at: ["members", "enabled"]) == .bool(false),
              snapshot.service.runtime.members?.enabled == false else { return "私聊状态已变化，请重新同步。" }
        if let reason = snapshot.configurationBlocker { return reason }
        guard snapshot.config.value(at: ["members", "sharing"]) == .object([
            "tools": .object([:]), "skills": .object([:]), "readOnlyRoots": .array([]), "skillRoot": .null,
            "publicSearch": .bool(false), "readAttachments": .bool(true), "createFiles": .bool(true),
        ]), snapshot.config.value(at: ["wecom", "proactiveSend"]) == .bool(false) else {
            return "已有自定义范围，请核对「共享范围」后在「企微与服务」手动开启私聊。"
        }
        return inputBatchConfigurationIssues.first?.message ?? messageOutputConfigurationIssues.first?.message
    }

    private func matchesFirstChat(_ proposal: ConfigPreview) -> Bool {
        guard var expected = draft, proposal.currentRevision == revision, proposal.currentDigest == draftBaseDigest,
              proposal.nextRevision == revision + 1, proposal.changes.count == 1,
              let change = proposal.changes.first, change.path == "/members/enabled", change.risk == "high",
              change.before == .bool(false), change.after == .bool(true), !proposal.changeDigest.isEmpty,
              proposal.inventoryWarnings.isEmpty, proposal.configurationWarnings?.isEmpty != false,
              let updated = proposal.candidate.value(at: ["updatedAt"]) else { return false }
        expected.setValue(.bool(true), at: ["members", "enabled"])
        expected.setValue(.number(Double(proposal.nextRevision)), at: ["revision"])
        expected.setValue(updated, at: ["updatedAt"])
        return proposal.candidate == expected
    }

    // Preview a copy. Cancelling the confirmation never edits the shared draft.
    func prepareFirstChat() async -> ConfigPreview? {
        if let reason = firstChatBlocker { errorMessage = reason; return nil }
        guard var proposal = draft, let digest = draftBaseDigest else { return nil }
        proposal.setValue(.bool(true), at: ["members", "enabled"])
        var result: ConfigPreview?
        await perform(.previewing) {
            let checked = try await self.requestPreview(proposal, revision: self.revision, digest: digest)
            guard self.firstChatBlocker == nil, self.matchesFirstChat(checked) else {
                throw ControlClientError.operationFailed("预览与首次开通范围不一致，请同步后到「变更与回滚」核对。")
            }
            result = checked
        }
        return result
    }

    func confirmFirstChat(_ proposal: ConfigPreview) async {
        if let reason = firstChatBlocker { errorMessage = reason; return }
        guard !isBusy, matchesFirstChat(proposal) else {
            errorMessage = "开通预览已失效，请重新核对。"
            return
        }
        setBool(["members", "enabled"], value: true)
        preview = proposal
        await applyChanges(refreshCapabilities: false)
        guard errorMessage == nil, !hasChanges, let result = lastApplyResult,
              result.changeDigest == proposal.changeDigest else { return }
        guard result.serviceRestarted, let runtime = snapshot?.service.runtime, runtime.ready, runtime.wecomEnabled,
              runtime.configRevision == result.nextRevision, runtime.members?.enabled == true,
              snapshot?.config.value(at: ["members", "enabled"]) == .bool(true) else {
            notice = StoreNotice(tone: .warning, message: "已收到配置回执，尚未核实私聊服务就绪。请同步并检查「企微与服务」。")
            return
        }
        notice = StoreNotice(tone: .success, message: "私聊已开启，服务已就绪。请在企微单聊机器人，核对实际回复。")
    }

    func previewChanges() async {
        if let message = inputBatchConfigurationIssues.first?.message ?? messageOutputConfigurationIssues.first?.message {
            preview = nil
            errorMessage = message
            return
        }
        guard let draft, let baseRevision = draftBaseRevision, let baseDigest = draftBaseDigest else { return }
        guard !draftConflict else {
            errorMessage = "正式配置已变化，当前草稿不能直接预览或应用。"
            return
        }
        await perform(.previewing) {
            self.preview = nil
            let preview = try await self.requestPreview(draft, revision: baseRevision, digest: baseDigest)
            guard self.draft == draft, self.draftBaseDigest == baseDigest else {
                throw ControlClientError.operationFailed("预览期间草稿已变化，请重新生成变更清单。")
            }
            self.preview = preview
            self.notice = preview.changes.isEmpty
                ? StoreNotice(tone: .info, message: "草稿经规范化后没有可应用的实质变更。")
                : StoreNotice(tone: .info, message: "已生成 \(preview.changes.count) 项精确变更，请确认风险后应用。")
        }
    }

    func applyChanges(refreshCapabilities: Bool = true) async {
        guard let draft, let preview, let baseRevision = draftBaseRevision, let baseDigest = draftBaseDigest else { return }
        if let reason = snapshot?.configurationBlocker {
            errorMessage = reason
            return
        }
        guard !draftConflict, !preview.changes.isEmpty else {
            errorMessage = draftConflict ? "正式配置已变化，当前草稿不能应用。" : "没有可应用的实质变更。"
            return
        }
        await perform(.applying) {
            self.preview = nil
            let result: ConfigApplyResult = try await self.call(.request("apply", fields: [
                "expectedRevision": .number(Double(baseRevision)),
                "expectedDigest": .string(baseDigest),
                "confirmedChangeDigest": .string(preview.changeDigest),
                "reviewedToolPins": self.reviewedToolPins,
                "draft": draft,
            ]), as: ConfigApplyResult.self)
            // The apply call assigns a fresh updatedAt, so its full candidate digest can differ from the preview.
            guard result.changeDigest == preview.changeDigest else {
                throw ControlClientError.malformedResponse("应用回执与已确认预览不一致，当前草稿已保留。请重新预览。")
            }
            guard result.applied else {
                throw ControlClientError.malformedResponse("已确认预览包含变更，但后端返回无变更回执。当前草稿已保留，请同步后重试。")
            }
            guard result.currentRevision == baseRevision,
                  result.currentDigest == baseDigest,
                  result.nextRevision == baseRevision + 1 else {
                throw ControlClientError.malformedResponse("应用回执的修订号不符合预期，请同步状态确认。")
            }
            try await self.reloadAfterMutation(result: result, refreshCapabilities: refreshCapabilities && self.hasScannedInventory)
            self.lastApplyResult = result
            let restartText = result.serviceRestarted ? "并已完成服务健康检查" : "；服务当时未运行，无需重启"
            self.notice = StoreNotice(tone: .success, message: "配置已应用为 r\(result.nextRevision)\(restartText)。")
        }
    }

    func applyMessageDesignChanges() async {
        guard messageDesignChangeCount > 0 else {
            errorMessage = "消息设置没有可应用的修改。"
            return
        }
        guard nonMessageDesignChangeCount == 0 else {
            errorMessage = "当前草稿还包含其他页面的修改。为避免误应用，请先在“变更与回滚”中处理这些修改。"
            return
        }
        guard !draftConflict else {
            errorMessage = "正式配置已变化，当前草稿不能应用。"
            return
        }
        guard snapshot?.canApply == true else {
            errorMessage = snapshot?.configurationBlocker ?? "请先同步服务状态。"
            return
        }
        guard preview?.changes.isEmpty == false else {
            errorMessage = "配置预览已失效，请重新点击“预览并应用”。"
            return
        }
        await applyChanges()
        if !hasChanges, errorMessage == nil, let result = lastApplyResult {
            let restartText = result.serviceRestarted ? "并已完成服务健康检查" : "；服务当时未运行，无需重启"
            notice = StoreNotice(
                tone: .success,
                message: "消息设置已应用为 r\(result.nextRevision)\(restartText)。新对话将使用新配置。"
            )
        }
    }

    func rollback(to revision: Int) async {
        guard let baseRevision = draftBaseRevision, let baseDigest = draftBaseDigest else { return }
        if let reason = snapshot?.configurationBlocker {
            errorMessage = reason
            return
        }
        guard !hasChanges, !draftConflict else {
            errorMessage = "恢复历史修订前，请先处理当前未应用草稿。"
            return
        }
        await perform(.rollingBack) {
            let result: ConfigApplyResult = try await self.call(.request("rollback", fields: [
                "targetRevision": .number(Double(revision)),
                "expectedRevision": .number(Double(baseRevision)),
                "expectedDigest": .string(baseDigest),
            ]), as: ConfigApplyResult.self)
            guard result.applied else {
                throw ControlClientError.operationFailed("历史修订没有产生可恢复的实质变更。")
            }
            guard result.currentRevision == baseRevision,
                  result.currentDigest == baseDigest,
                  result.nextRevision == baseRevision + 1 else {
                throw ControlClientError.malformedResponse("恢复回执与当前配置基线不一致，请同步状态确认。")
            }
            try await self.reloadAfterMutation(result: result, refreshCapabilities: self.hasScannedInventory)
            self.lastApplyResult = result
            self.notice = StoreNotice(tone: .success, message: "修订 r\(revision) 已作为新修订 r\(result.nextRevision) 恢复。")
        }
    }

    var shouldObserveService: Bool { snapshot?.service.isStarting == true || snapshot?.service.lifecycle == "UNKNOWN" }

    /// Keep the dashboard current without adopting configuration or touching its draft.
    func refreshReadyStatus() async throws {
        guard !isBusy, !shouldObserveService, let snapshot else { return }
        serviceStatusGeneration += 1
        let generation = serviceStatusGeneration
        let service: ServiceStatus
        do {
            service = try await call(.request("service", fields: ["action": .string("status")]), as: ServiceStatus.self)
        } catch {
            // A failed or superseded poll must never enable a configuration change.
            guard !Task.isCancelled, !isBusy, generation == serviceStatusGeneration, snapshot.digest == self.snapshot?.digest else { return }
            var last = snapshot.service
            last.maintenanceSnapshot = .init(idle: false, blockers: ["STATE_NOT_INSPECTABLE"])
            try await replaceServiceStatus(last)
            throw error
        }
        try Task.checkCancellation()
        guard !isBusy, generation == serviceStatusGeneration, snapshot.digest == self.snapshot?.digest else { return }
        try await replaceServiceStatus(service)
    }

    // View cancellation never cancels a start request.
    func observeServiceStatus(maxPolls: Int = 300, interval: Duration = .seconds(2)) async {
        for _ in 0..<maxPolls {
            do { try await Task.sleep(for: interval) } catch { return }
            guard !Task.isCancelled, shouldObserveService else { return }
            if isBusy { continue }
            let generation = serviceStatusGeneration
            do {
                let service: ServiceStatus = try await call(.request("service", fields: ["action": .string("status")]), as: ServiceStatus.self)
                guard !Task.isCancelled else { return }
                guard generation == serviceStatusGeneration, !isBusy else { continue }
                try await replaceServiceStatus(service)
                serviceObservationMessage = service.runtime.ready ? "已确认服务就绪。" : service.startupDescription
                if !service.isStarting && service.lifecycle != "UNKNOWN" { return }
            } catch {
                guard !Task.isCancelled, generation == serviceStatusGeneration else { return }
                serviceObservationMessage = "暂时无法读取启动进度；可点击同步重新确认。"
                return
            }
        }
        serviceObservationMessage = "本次进度观察已结束；请同步查询当前状态。服务未被停止。"
    }

    private static func isServiceReadinessTimeout(_ error: Error) -> Bool {
        if case ControlClientError.timedOut = error { return true }
        if case ControlClientError.operationFailed(let message) = error {
            return message.contains("未在 30 秒内就绪") || message.contains("等待就绪超时")
        }
        return false
    }

    func serviceAction(_ action: String) async {
        guard ["status", "start", "stop", "restart"].contains(action) else { return }
        await perform(.controllingService) {
            self.serviceStatusGeneration += 1
            self.serviceObservationMessage = nil
            let service: ServiceStatus
            do {
                service = try await self.call(.request("service", fields: ["action": .string(action)]), as: ServiceStatus.self)
            } catch {
                // Older helpers may time out while the service continues starting.
                if let service: ServiceStatus = try? await self.call(.request("service", fields: ["action": .string("status")]), as: ServiceStatus.self) {
                    try await self.replaceServiceStatus(service)
                    if Self.isServiceReadinessTimeout(error) && (service.isStarting || service.runtime.ready) {
                        self.notice = StoreNotice(tone: .info, message: service.runtime.ready
                            ? "原请求未及时返回，现已确认服务就绪。" : "原请求未及时返回，服务仍在启动，正在观察进度。")
                        return
                    }
                }
                throw error
            }
            try await self.replaceServiceStatus(service)
            self.notice = StoreNotice(tone: service.isStarting ? .info : .success,
                message: service.isStarting ? "启动请求已受理，正在确认就绪状态。" : "服务状态已更新。")
        }
    }

    func setLoginAutoStart(_ enabled: Bool) async {
        guard snapshot?.service.launchAgentInstalled == true else {
            errorMessage = "尚未安装 LaunchAgent 启动项，请先重新安装本地服务。"
            return
        }
        serviceStatusGeneration += 1
        let action = enabled ? "enable-login-autostart" : "disable-login-autostart"
        await perform(.controllingService) {
            let service: ServiceStatus = try await self.call(.request("service", fields: ["action": .string(action)]), as: ServiceStatus.self)
            try await self.replaceServiceStatus(service)
            self.notice = StoreNotice(
                tone: .success,
                message: "登录后自动启动已\(enabled ? "开启" : "关闭")；当前服务未停止，设置从下次登录起生效。"
            )
        }
    }

    func checkFileEnvironment() async {
        await perform(.diagnosing) {
            self.fileEnvironment = nil
            self.fileEnvironment = try await self.readPage(.request("fileEnvironment"), as: FileEnvironment.self)
        }
    }

    func runDoctor() async {
        await perform(.diagnosing) {
            self.fileEnvironment = nil
            do {
                self.fileEnvironment = try await self.readPage(.request("fileEnvironment"), as: FileEnvironment.self)
            } catch {
                try Task.checkCancellation()
                self.fileEnvironment = .unknown
            }
            self.doctorChecks = try await self.call(.request("doctor"), as: [DoctorCheck].self)
            self.inputBatchDiagnosticsError = nil
            do {
                self.inputBatchDiagnostics = try await self.call(
                    .request("inputBatchDiagnostics", fields: ["limit": .number(50)]),
                    as: InputBatchDiagnosticsSnapshot.self
                )
            } catch {
                self.inputBatchDiagnosticsError = error.localizedDescription
            }
            let requiredFailure = self.doctorChecks.contains(where: { $0.required && !$0.ok })
            if requiredFailure {
                self.notice = StoreNotice(tone: .warning, message: "检查发现必须处理的问题。")
            } else if self.inputBatchDiagnosticsError != nil {
                self.notice = StoreNotice(tone: .warning, message: "上线检查已完成，但输入批次诊断明细读取失败。")
            } else if self.fileEnvironment == .unknown || self.fileEnvironment?.limited.isEmpty == false {
                self.notice = StoreNotice(tone: .info, message: "必须项检查通过，请查看本机文件环境的可选项。")
            } else {
                self.notice = StoreNotice(tone: .success, message: "上线前检查通过。")
            }
        }
    }

    func refreshInputBatchDiagnostics() async {
        await perform(.readingInputBatches) {
            self.inputBatchDiagnosticsError = nil
            do {
                self.inputBatchDiagnostics = try await self.readPage(
                    .request("inputBatchDiagnostics", fields: ["limit": .number(50)]),
                    as: InputBatchDiagnosticsSnapshot.self
                )
                self.notice = StoreNotice(tone: .success, message: "输入批次诊断已刷新。")
            } catch {
                if !ControlClientError.isCancellation(error) {
                    self.inputBatchDiagnosticsError = error.localizedDescription
                }
                throw error
            }
        }
    }

    func refreshDiagnostics() async {
        await perform(.readingDiagnostics) {
            self.diagnosticHealth = try await self.readPage(.request("diagnosticsStatus"), as: DiagnosticHealth.self)
        }
    }

    func analyzeDiagnostics(windowMinutes: Int = 60) async {
        guard [10, 60, 1_440].contains(windowMinutes) else { return }
        await perform(.analyzingDiagnostics) {
            self.diagnosticAnalysis = try await self.call(.request("diagnosticsAnalyze", fields: [
                "windowMinutes": .number(Double(windowMinutes)),
                "taskId": .null,
            ]), as: DiagnosticAnalysis.self)
            self.diagnosticHealth = try await self.call(.request("diagnosticsStatus"), as: DiagnosticHealth.self)
            self.notice = StoreNotice(tone: .success, message: "本地诊断分析已完成，共读取 \(self.diagnosticAnalysis?.eventsRead ?? 0) 条事件。")
        }
    }

    func recordRecentIssue() async {
        diagnostics.record(
            "app.issue.bookmarked",
            level: .warn,
            component: "diagnostic-center",
            attributes: ["windowMinutes": "10", "revision": String(revision)]
        )
        await analyzeDiagnostics(windowMinutes: 10)
    }

    func exportDiagnostics(windowMinutes: Int = 60, includeScreenshot: Bool = false) async {
        guard [10, 60, 1_440].contains(windowMinutes) else { return }
        if includeScreenshot, !diagnostics.captureWindow(NSApp.keyWindow ?? NSApp.mainWindow) {
            errorMessage = "无法捕获当前控制台窗口，诊断包未生成。可取消截图后重试。"
            return
        }
        defer {
            if includeScreenshot { diagnostics.clearPendingScreenshot() }
        }
        await perform(.exportingDiagnostics) {
            let bundle: DiagnosticBundleResult = try await self.call(.request("diagnosticsExport", fields: [
                "windowMinutes": .number(Double(windowMinutes)),
                "taskId": .null,
                "includeScreenshot": .bool(includeScreenshot),
            ]), as: DiagnosticBundleResult.self)
            self.lastDiagnosticBundle = bundle
            self.diagnosticAnalysis = bundle.analysis
            self.notice = StoreNotice(tone: .success, message: "脱敏诊断包 \(bundle.bundleId) 已生成，可在诊断中心打开。")
        }
    }

    func setEnhancedDiagnostics(minutes: Int?) async {
        guard minutes == nil || minutes == 10 || minutes == 30 else { return }
        await perform(.changingDiagnostics) {
            let result: DiagnosticEnhancedResult = try await self.call(.request("diagnosticsEnhanced", fields: [
                "minutes": minutes.map { .number(Double($0)) } ?? .null,
            ]), as: DiagnosticEnhancedResult.self)
            self.diagnosticHealth = try await self.call(.request("diagnosticsStatus"), as: DiagnosticHealth.self)
            self.notice = result.enhancedUntil == nil
                ? StoreNotice(tone: .info, message: "增强诊断已关闭，日志级别恢复为正式配置。")
                : StoreNotice(tone: .success, message: "增强诊断已开启，将在 \(result.enhancedUntil!) 自动结束。")
        }
    }

    func recordNavigation(_ page: String) {
        diagnostics.record("app.navigation.changed", component: "navigation", attributes: ["page": page])
    }

    func resetDraft() {
        guard let snapshot else { return }
        cancelInventoryRefresh()
        adopt(snapshot)
        notice = StoreNotice(tone: .info, message: "草稿已放弃，已恢复到上次同步的配置 r\(revision)。")
        diagnostics.record("app.draft.reset", component: "bridge-store", outcome: "succeeded", attributes: ["revision": String(revision)])
    }

    func dismissNotice() {
        notice = nil
    }

    func boolValue(_ path: [String], fallback: Bool = false) -> Bool {
        draft?.value(at: path)?.boolValue ?? fallback
    }

    func setBool(_ path: [String], value: Bool) {
        set(.bool(value), at: path)
    }

    func stringValue(_ path: [String], fallback: String = "") -> String {
        draft?.value(at: path)?.stringValue ?? fallback
    }

    func setString(_ path: [String], value: String) {
        set(.string(value), at: path)
    }

    func readConsole<T: Decodable & Sendable>(_ command: String, as type: T.Type,
                                              page: Int? = nil, pageSize: Int? = nil) async throws -> T {
        let base = revision
        var fields = ["revision": JSONValue.number(Double(base))]
        if let page { fields["page"] = .number(Double(page)) }
        if let pageSize { fields["pageSize"] = .number(Double(pageSize)) }
        let value = try await readPage(.request(command, fields: fields), as: type)
        guard revision == base else { throw ControlClientError.operationFailed("配置已更新，请刷新。") }
        return value
    }

    func sharedItems(_ kind: SharingKind) -> [SharingItem] {
        let rows = inventoryIsCurrent ? inventory?.items.filter { $0.kind == kind } ?? [] : []
        let keys = Set(rows.map(\.key))
        // A pending removal must remain inspectable even when the source is offline.
        let missing = Set(kind.selections(draft).keys).union(kind.selections(snapshot?.config).keys)
            .subtracting(keys).sorted()
        return rows + missing.map { .offline($0, kind: kind) }
    }

    private func invalidateSharingEdits() {
        sharingGeneration += 1
        lastSharingAddition = []
    }

    @discardableResult
    func applySharingBatch(_ batch: SharingBatch) -> Bool {
        guard batch.generation == sharingGeneration, !draftConflict, !isBusy,
              let kind = batch.targets.first?.item.kind else { return false }
        let selected = kind.selections(draft)
        guard batch.targets.allSatisfy({ row in
            row.item.kind == kind && row.item.source == batch.source && selected[row.item.key] == row.pin
        }) else { return false }
        let items = batch.targets.map(\.item)
        chooseShared(items, enabled: batch.action != .remove, reconfirm: batch.action == .renew)
        guard sharingGeneration != batch.generation else { return false }
        // Only ordinary additions can be undone. Never restore revoked or superseded grants.
        if batch.action == .add { lastSharingAddition = items }
        return true
    }

    func undoSharingAddition() {
        guard !isBusy, inventoryIsCurrent, !lastSharingAddition.isEmpty else { return }
        chooseShared(lastSharingAddition, enabled: false)
    }

    func chooseShared(_ rows: [SharingItem], enabled: Bool, reconfirm: Bool = false) {
        guard !draftConflict, let kind = rows.first?.kind, rows.allSatisfy({ $0.kind == kind }) else { return }
        if enabled {
            guard inventoryIsCurrent, let inventory,
                  rows.allSatisfy({ $0.canSelectInBulk && inventory.items.contains($0) }) else { return }
        }
        var selected = kind.selections(draft)
        for row in rows {
            if enabled {
                let alreadySelected = selected[row.key] != nil
                if alreadySelected != reconfirm { continue }
            }
            selected[row.key] = enabled ? row.pin : nil
            if kind == .tools { reviewedTools[row.key] = nil }
        }
        if selected != kind.selections(draft) { set(.object(selected.mapValues(JSONValue.string)), at: kind.path) }
    }

    func confirmReviewedTool(_ row: SharingItem) {
        guard !draftConflict, inventoryIsCurrent, inventory?.items.contains(row) == true,
              row.kind == .tools, row.review != nil, row.canSelect, let pin = row.pin else { return }
        var selected = SharingKind.tools.selections(draft)
        guard selected[row.key] != pin else { return }
        selected[row.key] = pin
        reviewedTools[row.key] = pin
        set(.object(selected.mapValues(JSONValue.string)), at: SharingKind.tools.path)
    }

    var readOnlyRoots: [String] {
        draft?.value(at: ["members", "sharing", "readOnlyRoots"])?.arrayValue?.compactMap(\.stringValue) ?? []
    }

    func setReadOnlyRoots(_ roots: [String]) {
        // Match the configuration reader's UTF-16 ordering for directory issue indexes.
        let paths = Set(roots).sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
        guard !draftConflict, paths != readOnlyRoots else { return }
        set(.array(paths.map(JSONValue.string)), at: ["members", "sharing", "readOnlyRoots"])
    }

    func setSkillRoot(_ root: String?) {
        guard !draftConflict else { return }
        set(root.map(JSONValue.string) ?? .null, at: ["members", "sharing", "skillRoot"])
    }

    private func updateMemberField(_ key: String, _ value: JSONValue?) {
        updateMemberFields { $0[key] = value }
    }

    private func updateMemberFields(_ update: (inout [String: JSONValue]) -> Void) {
        guard !draftConflict, var values = draft?.objectValue else { return }
        var members = values["members"]?.objectValue ?? [:]
        update(&members)
        values["members"] = members.isEmpty && draftBaseConfig?.value(at: ["members"]) == nil ? nil : .object(members)
        if draft != .object(values) { set(.object(values), at: []) }
    }

    func selectModel(_ model: ConsoleModel?) {
        let key = "members"
        let effort = stringValue([key, "reasoningEffort"])
        let resetFast = stringValue([key, "serviceTier"]) == "priority"
            && (model == nil || (model?.serviceTiers != nil && model?.fastTier == nil))
        updateMemberFields { members in
            if let model {
                members["model"] = .string(model.id)
                if !effort.isEmpty && !model.efforts.contains(effort) { members["reasoningEffort"] = .null }
            } else {
                let base = draftBaseConfig?.value(at: [key])?.objectValue
                for field in ["model", "reasoningEffort"] {
                    members[field] = base?[field] == nil ? nil : .null
                }
            }
            if resetFast { members["serviceTier"] = .string("default") }
        }
    }

    func selectEffort(_ effort: String, model: ConsoleModel) {
        let key = "members"
        guard model.matches(stringValue([key, "model"])), effort.isEmpty || model.efforts.contains(effort) else { return }
        set(effort.isEmpty ? .null : .string(effort), at: [key, "reasoningEffort"])
    }

    func selectServiceTier(_ tier: String, model: ConsoleModel?) {
        let key = "members"
        switch tier {
        case "":
            updateMemberField("serviceTier", nil)
        case "default":
            set(.string(tier), at: [key, "serviceTier"])
        case "priority":
            guard let model, model.matches(stringValue([key, "model"])), model.fastTier != nil else { return }
            set(.string(tier), at: [key, "serviceTier"])
        default:
            return
        }
    }

    func intValue(_ path: [String], fallback: Int = 0) -> Int {
        draft?.value(at: path)?.intValue ?? fallback
    }

    var maxConcurrentUsers: Int {
        get { intValue(["limits", "maxConcurrentUsers"], fallback: 3) }
        set {
            guard var limits = draft?.value(at: ["limits"])?.objectValue else { return }
            let implicitDefault = newValue == 3 && draftBaseConfig?.value(at: ["limits", "maxConcurrentUsers"]) == nil
            limits["maxConcurrentUsers"] = implicitDefault ? nil : .number(Double(newValue))
            set(.object(limits), at: ["limits"])
        }
    }

    var artifactRetentionRange: ClosedRange<Int> {
        1...365
    }

    func setInt(_ path: [String], value: Int) {
        set(.number(Double(value)), at: path)
    }

    func resetMessageDesignDraft() {
        guard let draftBaseConfig else { return }
        mutate { draft in
            for path in Self.messageDesignRootPaths {
                if let value = draftBaseConfig.value(at: path) {
                    draft.setValue(value, at: path)
                }
            }
        }
        notice = StoreNotice(tone: .info, message: "已撤销消息、输入与附件设置。其他页面的草稿保持不变。")
    }

    private func set(_ value: JSONValue, at path: [String]) {
        mutate { $0.setValue(value, at: path) }
    }

    private func mutate(_ body: (inout JSONValue) -> Void) {
        guard var value = draft else { return }
        cancelInventoryRefresh()
        let previousContext = discoveryContext(for: value)
        body(&value)
        draft = value
        preview = nil
        notice = nil
        if discoveryContext(for: value) != previousContext {
            invalidateInventory()
        }
        diagnostics.record(
            "app.draft.changed",
            component: "bridge-store",
            operationId: diagnosticOperationId,
            attributes: [
                "hasChanges": hasChanges ? "true" : "false",
            ]
        )
    }

    private static let messageDesignRootPaths: [[String]] = [
        ["inputBatch"], ["wecom", "inlineMaxBytes"], ["wecom", "streamMaxLifetimeMs"],
        ["wecom", "fileAckTimeoutMs"], ["wecom", "proactiveSend"], ["limits", "followUpTtlMs"],
        ["limits", "maxPromptChars"], ["limits", "maxAttachmentsPerTask"],
        ["limits", "maxAttachmentBytes"], ["limits", "maxTotalAttachmentBytes"], ["limits", "extractedTextChars"],
    ]

    private static func isMessageDesignPath(_ path: [String]) -> Bool {
        messageDesignRootPaths.contains { path.starts(with: $0) }
    }

    private var draftChangePaths: [[String]] {
        guard let draftBaseConfig, let draft else { return [] }
        var paths: [[String]] = []
        Self.collectChangePaths(before: draftBaseConfig, after: draft, path: [], into: &paths)
        return paths.filter { $0 != ["revision"] && $0 != ["updatedAt"] }
    }

    private static func collectChangePaths(
        before: JSONValue?,
        after: JSONValue?,
        path: [String],
        into paths: inout [[String]]
    ) {
        guard before != after else { return }
        let beforeObject = before?.objectValue
        let afterObject = after?.objectValue
        if beforeObject != nil || afterObject != nil {
            let keys = Set(beforeObject?.keys ?? Dictionary<String, JSONValue>().keys)
                .union(afterObject?.keys ?? Dictionary<String, JSONValue>().keys)
                .sorted()
            for key in keys {
                collectChangePaths(
                    before: beforeObject?[key],
                    after: afterObject?[key],
                    path: path + [key],
                    into: &paths
                )
            }
            return
        }
        let beforeArray = before?.arrayValue
        let afterArray = after?.arrayValue
        if beforeArray != nil || afterArray != nil {
            let count = max(beforeArray?.count ?? 0, afterArray?.count ?? 0)
            for index in 0..<count {
                collectChangePaths(
                    before: beforeArray.flatMap { index < $0.count ? $0[index] : nil },
                    after: afterArray.flatMap { index < $0.count ? $0[index] : nil },
                    path: path + [String(index)],
                    into: &paths
                )
            }
            return
        }
        paths.append(path)
    }

    private func readPage<T: Decodable & Sendable>(_ request: JSONValue, as type: T.Type) async throws -> T {
        let value = try await call(request, as: type)
        try Task.checkCancellation()
        return value
    }

    private func call<T: Decodable & Sendable>(_ request: JSONValue, as type: T.Type) async throws -> T {
        guard let client else { throw ControlClientError.invalidBundleConfiguration("本地控制助手未配置") }
        var instrumented = request
        if let diagnosticOperationId, request.value(at: ["operationId"]) == nil {
            instrumented.setValue(.string(diagnosticOperationId), at: ["operationId"])
        }
        let value = try await client.call(instrumented)
        do {
            return try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
        } catch {
            throw ControlClientError.malformedResponse("控制助手返回了无法识别的数据：\(error.localizedDescription)")
        }
    }

    private func loadSnapshotAndHistory() async throws -> (ControlSnapshot, [ConfigHistoryEntry]) {
        async let snapshot: ControlSnapshot = call(.request("snapshot"), as: ControlSnapshot.self)
        async let history: [ConfigHistoryEntry] = call(.request("history"), as: [ConfigHistoryEntry].self)
        return try await (snapshot, history)
    }

    private func replaceServiceStatus(_ service: ServiceStatus) async throws {
        if let current = snapshot {
            let sameRevision = service.runtime.configRevision == revision
            // Some service actions (and older helpers) only return task counts.
            // Keep the last maintenance check until a matching read replaces it.
            let maintenance = (sameRevision ? service.maintenanceSnapshot : nil) ?? current.maintenanceSnapshot
            snapshot = ControlSnapshot(
                runtimeManagement: current.runtimeManagement,
                maintenanceSnapshot: maintenance,
                config: current.config,
                digest: current.digest,
                service: sameRevision ? service : current.service,
                contexts: current.contexts,
                canApply: sameRevision && service.runtime.tasks.queuedTasks == 0 && service.runtime.tasks.activeTasks == 0
                    && (maintenance?.idle ?? current.canApply)
            )
            guard sameRevision else {
                preview = nil
                let message = "配置已更新，请同步后查看。同步会保留未应用的草稿。"
                notice = StoreNotice(tone: .warning, message: message)
                throw ControlClientError.operationFailed(message)
            }
            return
        }
        let (fresh, freshHistory) = try await loadSnapshotAndHistory()
        history = freshHistory
        adopt(fresh)
    }

    private func reloadAfterMutation(result: ConfigApplyResult, refreshCapabilities: Bool) async throws {
        let fresh: ControlSnapshot
        let history: [ConfigHistoryEntry]
        do {
            (fresh, history) = try await loadSnapshotAndHistory()
        } catch {
            invalidateInventory()
            throw ControlClientError.operationFailed(
                "后端已返回配置成功回执，但正式配置回读失败。请立即同步状态确认当前修订：\(error.localizedDescription)"
            )
        }
        let freshRevision = fresh.config.value(at: ["revision"])?.intValue ?? fresh.service.runtime.configRevision
        guard freshRevision == result.nextRevision, fresh.digest == result.candidateDigest else {
            invalidateInventory()
            throw ControlClientError.operationFailed(
                "后端已返回配置回执，但正式配置回读结果不一致。请立即同步状态，确认当前修订后再继续操作。"
            )
        }

        let previousContext = draftBaseConfig.map { discoveryContext(for: $0) }
        let previousSharing = draftBaseConfig.map { sharingContext(for: $0) }
        let canReuseInventory = inventoryIsCurrent
            && previousContext == discoveryContext(for: fresh.config)
            && previousSharing == sharingContext(for: fresh.config)
        self.history = history
        adopt(fresh)

        // A presentation-only change does not invalidate the discovered catalog.
        if canReuseInventory { return }
        guard refreshCapabilities else {
            invalidateInventory()
            return
        }
        refreshInventoryAfterApply()
    }

    private func sharingContext(for config: JSONValue) -> JSONValue {
        config.value(at: ["members", "sharing"]) ?? .null
    }

    private func refreshInventoryAfterApply() {
        invalidateInventory()
        guard let draft, let baseRevision = draftBaseRevision, let baseDigest = draftBaseDigest else { return }
        let id = UUID()
        let context = discoveryContext(for: draft)
        inventoryRefreshId = id
        inventoryRefreshing = true
        inventoryRefreshTask = Task { [weak self] in
            guard let self else { return }
            let startedAt = Date()
            defer {
                if self.inventoryRefreshId == id {
                    self.inventoryRefreshing = false
                    self.inventoryRefreshId = nil
                    self.inventoryRefreshTask = nil
                }
            }
            do {
                let refreshed: CapabilityInventory = try await self.call(.request("inventory", fields: [
                    "operationId": .string(id.uuidString.lowercased()),
                    "expectedRevision": .number(Double(baseRevision)),
                    "expectedDigest": .string(baseDigest),
                    "draft": draft,
                ]), as: CapabilityInventory.self)
                guard !Task.isCancelled, self.inventoryRefreshId == id,
                      !self.draftConflict, self.draft == draft,
                      self.draftBaseRevision == baseRevision, self.draftBaseDigest == baseDigest,
                      self.discoveryContext(for: draft) == context else { return }
                guard refreshed.sourceRevision == baseRevision, refreshed.sourceDigest == baseDigest else {
                    throw ControlClientError.malformedResponse("能力清单来源与已应用配置不一致")
                }
                self.inventory = refreshed
                self.inventoryContext = context
                self.inventoryRefreshWarning = refreshed.warnings.isEmpty ? nil : refreshed.warnings.joined(separator: "；")
                self.diagnostics.record("app.inventory-background.completed", component: "bridge-store",
                    operationId: id.uuidString.lowercased(), outcome: "succeeded",
                    durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000))
            } catch {
                guard !Task.isCancelled, self.inventoryRefreshId == id else { return }
                self.inventoryRefreshWarning = "配置已应用，但共享清单刷新失败。请重新扫描：\(error.localizedDescription)"
                self.diagnostics.record("app.inventory-background.failed", level: .warn, component: "bridge-store",
                    operationId: id.uuidString.lowercased(), outcome: "failed",
                    durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000))
            }
        }
    }

    private func cancelInventoryRefresh() {
        inventoryRefreshId = nil
        inventoryRefreshTask?.cancel()
        inventoryRefreshTask = nil
        inventoryRefreshing = false
    }

    private func adopt(_ fresh: ControlSnapshot) {
        if let base = draftBaseConfig, discoveryContext(for: base) != discoveryContext(for: fresh.config)
            || sharingContext(for: base) != sharingContext(for: fresh.config) {
            invalidateInventory()
        }
        snapshot = fresh
        draftBaseConfig = fresh.config
        draftBaseDigest = fresh.digest
        draftBaseRevision = fresh.config.value(at: ["revision"])?.intValue ?? fresh.service.runtime.configRevision
        draft = fresh.config
        reviewedTools.removeAll()
        preview = nil
        draftConflict = false
        reselectSessionContext()
    }

    private func reselectSessionContext() {
        selectedSessionContextId = selectedSessionContextId.flatMap { id in
            sessionContexts.contains(where: { $0.id == id }) ? id : nil
        } ?? sessionContexts.first?.id
    }

    private func invalidateInventory() {
        cancelInventoryRefresh()
        inventoryRefreshWarning = nil
        inventory = nil
        inventoryContext = nil
    }

    private func discoveryContext(for config: JSONValue) -> JSONValue {
        .object(["codex": config.value(at: ["codex"]) ?? .null,
                 "readOnlyRoots": config.value(at: ["members", "sharing", "readOnlyRoots"]) ?? .array([]),
                 "skillRoot": config.value(at: ["members", "sharing", "skillRoot"]) ?? .null])
    }

    func cancelCurrentOperation() {
        guard activeOperation?.cancellable == true else { return }
        client?.cancelActiveCalls()
        notice = StoreNotice(tone: .info, message: "正在取消当前只读操作…")
        diagnostics.record(
            "app.operation.cancel-requested",
            level: .warn,
            component: "bridge-store",
            operationId: diagnosticOperationId,
            attributes: ["operation": activeOperation?.eventName ?? "unknown"]
        )
    }

    private func perform(_ kind: ControlOperation, _ operation: @escaping @MainActor () async throws -> Void) async {
        if kind.isPageRead {
            // SwiftUI can start the next page before the previous helper has exited.
            if activeOperation?.isPageRead == true {
                for await current in $activeOperation.values {
                    if current == nil { break }
                }
            }
            guard !Task.isCancelled else { return }
        }
        guard !isBusy else {
            notice = StoreNotice(tone: .warning, message: "已有操作正在进行，请等待完成或先取消。")
            diagnostics.record("app.operation.rejected-busy", level: .warn, component: "bridge-store", attributes: ["requested": kind.eventName])
            return
        }
        let operationId = UUID().uuidString.lowercased()
        cancelInventoryRefresh()
        let startedAt = Date()
        diagnosticOperationId = operationId
        activeOperation = kind
        errorMessage = nil
        notice = nil
        diagnostics.record(
            "app.\(kind.eventName).started",
            component: "bridge-store",
            operationId: operationId,
            outcome: "started",
            attributes: ["revision": String(revision), "draftChanged": hasChanges ? "true" : "false"]
        )
        defer {
            activeOperation = nil
            diagnosticOperationId = nil
        }
        do {
            try await operation()
            diagnostics.record(
                "app.\(kind.eventName).completed",
                component: "bridge-store",
                operationId: operationId,
                outcome: "succeeded",
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000),
                attributes: ["revision": String(revision), "draftChanged": hasChanges ? "true" : "false"]
            )
        } catch where kind.cancellable && ControlClientError.isCancellation(error) {
            let leftPage = kind.isPageRead && Task.isCancelled
            if !leftPage {
                notice = StoreNotice(tone: .info, message: "操作已取消，未修改正式配置。")
            }
            diagnostics.record(
                "app.\(kind.eventName).cancelled",
                level: leftPage ? .info : .warn,
                component: "bridge-store",
                operationId: operationId,
                outcome: "cancelled",
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000)
            )
        } catch ControlClientError.timedOut(let seconds) {
            notice = nil
            errorMessage = ControlClientError.timedOut(seconds).localizedDescription
            diagnostics.record(
                "app.\(kind.eventName).timed-out",
                level: .error,
                component: "bridge-store",
                operationId: operationId,
                outcome: "timed_out",
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000)
            )
        } catch {
            notice = nil
            errorMessage = error.localizedDescription
            diagnostics.record(
                "app.\(kind.eventName).failed",
                level: .error,
                component: "bridge-store",
                operationId: operationId,
                outcome: "failed",
                durationMs: Int(Date().timeIntervalSince(startedAt) * 1_000),
                attributes: ["error": error.localizedDescription]
            )
        }
    }
}

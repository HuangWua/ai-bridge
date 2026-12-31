#if BRIDGE_PREVIEW
import SwiftUI

enum PreviewScenario: String, CaseIterable, Sendable {
    case active = "运行中", empty = "暂无对话", offline = "服务离线", missing = "额度未知"
}

struct DemoConsole: View {
    @State private var scenario: PreviewScenario
    let page: ConsolePage
    private let preparedStore: BridgeStore?

    init(scenario: PreviewScenario = .active, page: ConsolePage = .overview, preparedStore: BridgeStore? = nil) {
        self.preparedStore = preparedStore
        _scenario = State(initialValue: scenario)
        self.page = page
    }

    var body: some View {
        let selected = scenario
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Label("离线预览", systemImage: "eye").fontWeight(.semibold).foregroundStyle(AppPalette.blue)
                Text("合成数据 · 切换场景将重置草稿").foregroundStyle(AppPalette.slate)
                Spacer()
                Picker("演示场景", selection: $scenario) {
                    ForEach(PreviewScenario.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .labelsHidden().pickerStyle(.segmented).frame(width: 355)
            }
            .padding(.horizontal, 20).padding(.vertical, 10).background(AppPalette.rowSurface)
            Divider()
            ConsoleRootView(store: preparedStore ?? BridgeStore(client: PreviewClient(scenario: selected),
                                               diagnostics: AppDiagnosticLogger(stateDir: nil)), initialPage: page)
                .id(selected)
        }
    }
}

/// Compiled into the isolated preview bundle only. No fallback to the real helper.
struct PreviewClient: ControlRequesting {
    let scenario: PreviewScenario
    let now = Date()
    private let digest = String(repeating: "a", count: 64)
    func cancelActiveCalls() {}

    private func stamp(_ delta: TimeInterval) -> String {
        ISO8601DateFormatter().string(from: now.addingTimeInterval(delta))
    }
    private func json<T: Encodable>(_ value: T) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
    }

    private func config() throws -> JSONValue {
        guard let url = Bundle.main.url(forResource: "config.example", withExtension: "json") else {
            throw ControlClientError.invalidBundleConfiguration("未找到预览样例")
        }
        var result = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: url))
        let selected = scenario != .empty
        let tools: [String: JSONValue] = selected ? ["handbook/search": .string(digest),
            "marmot-ops/marmot_module_list": .string(String(repeating: "c", count: 64))] : [:]
        let skills: [String: JSONValue] = selected ? ["user/report": .string(digest)] : [:]
        result.setValue(.object([
            "enabled": .bool(scenario != .empty), "model": .string("gpt-preview"), "reasoningEffort": .string("medium"),
            "sharing": .object(["tools": .object(tools), "skills": .object(skills), "skillRoot": .null, "readOnlyRoots": .array([]),
                                 "readAttachments": .bool(true), "createFiles": .bool(true), "publicSearch": .bool(false)])
        ]), at: ["members"])
        return result
    }

    func call(_ request: JSONValue) async throws -> JSONValue {
        switch request.value(at: ["command"])?.stringValue {
        case "snapshot":
            return try json(ControlSnapshot(maintenanceSnapshot: .init(idle: false, blockers: ["离线预览"]), config: config(), digest: digest, service: service, contexts: nil, canApply: false))
        case "history": return .array([])
        case "inputBatchDiagnostics":
            return try json(InputBatchDiagnosticsSnapshot(capturedAt: stamp(0), summary: .init(open: 0,
                waitingMedia: 0, sealed: 0, failedLast24Hours: 0, interruptedLast24Hours: 0, healthIssues: 0),
                healthy: true, issueCounts: .init(openOverdue: 0, mediaOverdue: 0, sealedStale: 0,
                    taskLinkMissing: 0, taskLinkDuplicate: 0, taskStatusMismatch: 0, inboundMultiBatch: 0), entries: []))
        case "fileEnvironment":
            return try json(FileEnvironment(available: ["基础问答", "基础 Excel 和文档生成", "图表绘制"],
                                            limited: ["Office 文档预览"], missing: ["LibreOffice"],
                                            advice: "可先使用基础功能。请用同一 Mac 账号准备好 Codex 的文件组件后重试。"))
        case "service" where request.value(at: ["action"])?.stringValue == "status": return try json(service)
        case "privateChatOwners":
            return .object(["U-01": .string("林晓"), "U-02": .string("陈晨"), "U-04": .string("林晓"),
                            "U-05": .string("周怡"), "U-06": .string("王嘉宁")])
        case "privateChatSummary":
            return try json(summary(page: request.value(at: ["page"])?.intValue ?? 1,
                                    size: request.value(at: ["pageSize"])?.intValue ?? 20))
        case "modelCatalog":
            return .array(["gpt-preview", "gpt-compact"].map { name in
                .object(["id": .string(name), "model": .string(name), "name": .string(name),
                         "isDefault": .bool(name == "gpt-preview"), "efforts": .array([.string("low"),.string("medium"),.string("high")]),
                         "serviceTiers": .array([.object(["id": .string("priority"), "name": .string("快速"), "description": .string("演示档位")])])])
            })
        case "inventory":
            let draft = request.value(at: ["draft"])
            func row(_ kind: SharingKind, _ key: String, _ route: String, _ status: String, _ requires: [String] = []) -> SharingItem {
                let parts = key.components(separatedBy: "/")
                let chosen = kind.selections(draft)[key] != nil
                return SharingItem(kind: kind, key: key, name: parts.last!, source: parts.first!, pluginId: nil,
                                   route: route, pin: route == "unavailable" ? nil : digest, requires: requires, status: status,
                                   selected: chosen, verified: kind.selections(draft)[key] == digest && route != "unavailable")
            }
            let review = SharingItem(kind: .tools, key: "handbook/lookup", name: "lookup", source: "handbook",
                pluginId: "handbook@personal", route: "native", pin: String(repeating: "b", count: 64), requires: [],
                status: "需单独确认", selected: false, verified: false, review: "插件未声明只读，请先核实实现和上游账号只允许读取。")
            let rows: [SharingItem] = scenario == .empty ? [] : [
                row(.tools, "handbook/search", scenario == .offline ? "unavailable" : "native", scenario == .offline ? "来源离线" : "原生"),
                review,
                row(.tools, "handbook/read", "native", "原生"),
                row(.tools, "marmot-ops/marmot_module_list", "native", "原生"),
                row(.tools, "choerodon/get_status_scheme", "unavailable", "本机要求逐次询问"),
                row(.tools, "choerodon/add_comment", "unavailable", "包含写入操作"),
                row(.tools, "operations/search_current_version_of_a_long_resource_and_list_dependencies", "unavailable", "未核实来源"),
                row(.skills, "user/report", "native", "原生"), row(.skills, "repo/团队手册（查询）", "explicit", "仅点名"),
                row(.skills, "team@local/team:lookup", "native", "缺少可用依赖", ["operations"]),
                row(.skills, "repo/admin", "unavailable", "未核实技能来源或完整内容"),
            ]
            let roots = draft?.value(at: ["members", "sharing", "readOnlyRoots"])?.arrayValue ?? []
            let issues = roots.enumerated().compactMap { index, value -> CapabilityInventory.RootIssue? in
                let reason = ["/Example/Offline": "目录离线", "/Example/NAS": "连接超时"][value.stringValue ?? ""]
                return reason.map { .init(index: index, reason: $0) }
            }
            return try json(CapabilityInventory(capturedAt: stamp(0), sourceRevision: 1, sourceDigest: digest, items: rows,
                                                warnings: scenario == .offline ? ["部分来源离线，仍可撤销共享。"] : [],
                                                rootIssues: issues))
        case "memberAccess":
            if scenario == .offline { throw ControlClientError.operationFailed("离线样例暂时无法核对线程。") }
            return .object(["checkedAt": .string(stamp(0)), "unavailable": .array(scenario == .empty ? [] : [.string("marmot-ops/marmot_module_list")]), "skills": .array(scenario == .empty ? [] : [.string("user/report")]),
                "tools": .array(scenario == .empty ? [] : [.string("handbook/search")]),
                "calls": .array(scenario == .empty ? [] : [.object(["key": .string("handbook/search"),
                    "completed": .bool(true), "at": .string(stamp(-3600))])])])
        case "codexQuota":
            return .object(["fetchedAt":.string(stamp(0)), "windows": .array(scenario == .missing ? [] : [
                .object(["limitId": .string("预览"), "window": .string("primary"), "usedPercent": .number(26),
                         "windowDurationMins": .number(300), "resetsAt": .number(now.timeIntervalSince1970 + 7800)])
            ])])
        case "memberMetrics":
            return .object(["completed": .number(scenario == .empty ? 0 : 85), "failed": .number(scenario == .empty ? 0 : 2),
                            "timedOut": .number(0), "averageSeconds": scenario == .empty ? .null : .number(35)])
        case "preview":
            let base = try config()
            guard let draft = request.value(at: ["draft"]) else { break }
            let diff = changes(base, draft, path: "")
            return try json(ConfigPreview(currentRevision: 1, nextRevision: 2, currentDigest: digest, candidateDigest: digest,
                                          candidate: draft, changes: diff, changeDigest: digest, configurationWarnings: nil,
                                          inventoryWarnings: ["离线样例只用于核对变更，不会应用。"]))
        default: break
        }
        throw ControlClientError.operationFailed("离线预览未连接真实服务，此操作未执行。")
    }

    private func changes(_ lhs: JSONValue, _ rhs: JSONValue, path: String) -> [ConfigChange] {
        if lhs == rhs { return [] }
        if let a = lhs.objectValue, let b = rhs.objectValue {
            return Set(a.keys).union(b.keys).sorted().flatMap {
                changes(a[$0] ?? .null, b[$0] ?? .null, path: path + "/" + $0.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1"))
            }
        }
        return [ConfigChange(path: path, before: lhs, after: rhs, risk: path.hasPrefix("/members/sharing/") ? "high" : "medium")]
    }

    private func counts(_ total: Int, active: Int = 0, queued: Int = 0, failed: Int = 0, waiting: Int = 0, attention: Int = 0) -> PrivateChatSummary.Counts {
        .init(total: total, active: active, queued: queued, failed: failed, succeeded: total-active-queued-failed-waiting,
              cancelled: 0, needsAttention: attention, waiting: waiting, averageSeconds: total > 0 ? 35 : nil)
    }

    private var workload: PrivateChatSummary.Counts {
        if scenario == .empty { return counts(0) }
        if scenario == .offline { return counts(87, failed: 2, attention: 2) }
        return counts(90, active: 3, queued: 1, failed: 2, waiting: 1, attention: 2)
    }

    private func summary(page: Int, size: Int) -> PrivateChatSummary {
        typealias Info = PrivateChatSummary
        let number = scenario == .empty ? 0 : 15
        func files(_ n: Int, _ unit: Int) -> Info.Files {
            .init(count: n, bytes: n * unit, expired: 0, nextExpiryAt: n > 0 ? stamp(unit == 640000 ? 86400 : 604800) : nil)
        }
        let rows: [Info.Row] = (0..<number).dropFirst((page-1)*size).prefix(size).map { i in
            let active = i < workload.active
            let queued = !active && i < workload.active + workload.queued
            let failed = (6...7).contains(i)
            let waiting = i == 5 && workload.waiting > 0
            let received = Int(now.timeIntervalSince1970 * 1_000) - 160_000
            let problem = i == 12 || i == 13
            let delivery = i == 12 ? "UNCERTAIN" : i == 13 ? "FAILED" : "DELIVERED"
            let doc = Info.SentFile(id: "F-01", kind: "Word", bytes: 310000, status: delivery, receipt: problem ? (i == 12 ? "UNCERTAIN" : "REJECTED") : "ACKED",
                                    attempts: 1, stage: "message", durationMs: 1420, waitMs: 30000, elapsedMs: 384,
                                    reviewed: true, canCollect: true)
            let detail = Info.Reply(id: "T-DEMO", status: waiting ? "WAITING_INPUT" : "SUCCEEDED", revision: 1,
                                    receivedMs: received, expiresMs: waiting ? received + 86_400_000 : nil,
                                    cliVersion: "0.177.4", textReceipt: "ACKED",
                                    delivery: waiting ? "NOT_STARTED" : delivery, files: waiting ? [] : [doc])
            return Info.Row(id: String(format: "S-%04d", 1056-i), ownerRef: String(format: "U-%02d", (i%9)+1),
                            lastActivityAt: stamp(-Double(i * 126 + 22)),
                            latestStatus: active ? "RUNNING" : queued ? "QUEUED" : failed ? "FAILED" : waiting ? "WAITING_INPUT" : "SUCCEEDED",
                            tasks: counts(i < 3 && scenario == .offline ? 5 : 6,
                                          active: active ? 1 : 0, queued: queued ? 1 : 0, failed: failed ? 1 : 0, waiting: waiting ? 1 : 0, attention: problem ? 1 : 0),
                            attachments: files(2,640000), artifacts: files(1,310000), recent: [detail])
        }
        return Info(fetchedAt: stamp(0), enabled: true, page: page, pageSize: size, totalSessions: number,
                    totalUsers: number == 0 ? 0 : 9, tasks: workload,
                    attachments: files(number*2,640000), artifacts: files(number,310000), sessions: rows)
    }

    private var service: ServiceStatus {
        let ready = scenario != .offline
        let tasks = workload
        let runtime = RuntimeStatus(
            codexRuntime: .init(actualCliVersion: ready ? "0.177.4" : nil, previousVersion: ready ? "0.177.3" : nil,
                                rollbackDigest: ready ? digest : nil),
            running: ready, ready: ready, pid: nil, startedAt: ready ? stamp(-4200) : nil, readyAt: ready ? stamp(-4197) : nil,
            runtimeVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String, configRevision: 1,
            defaultModel: "gpt-preview", defaultReasoningEffort: "medium", wecomEnabled: true, proactiveSend: false,
            members: .init(enabled: scenario != .empty, users: tasks.total > 0 ? 9 : 0, total: tasks.total, active: tasks.active, queued: tasks.queued,
                           maxConcurrentUsers: ready ? 3 : nil),
            tasks: .init(totalTasks: tasks.total, queuedTasks: tasks.queued, activeTasks: tasks.active,
                         pendingOutbox: 0, waitingInput: tasks.waiting),
            inputBatches: .init(enabled: true, quietWindowMs: 2000, hardWindowMs: 20000, mediaWaitMs: 30000,
                                maxItems: 20, open: 0, waitingMedia: 0, sealed: 0, failedLast24Hours: 0, interruptedLast24Hours: 0, healthIssues: 0),
            messageOutput: .init(fileAckTimeoutMs: 30000, activeFileAckTimeoutMs: ready ? 30000 : nil,
                                 activeFileAckAdapter: ready ? "demo" : nil, followUpTtlMs: 86400000,
                                 streamMaxLifetimeMs: 300000, inlineMaxBytes: 20480,
                                 activeStreamMaxLifetimeMs: ready ? 300000 : nil, activeInlineMaxBytes: ready ? 20480 : nil))
        return .init(lifecycle: ready ? "READY" : "STOPPED", launchAgentInstalled: true, launchAgentLoaded: ready,
                     loginAutoStartEnabled: true, runtime: runtime)
    }
}
#endif

import Foundation

private enum RegressionFailure: Error, CustomStringConvertible {
    case assertion(String)

    var description: String {
        switch self {
        case .assertion(let message): return message
        }
    }
}

private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw RegressionFailure.assertion(message) }
}

private func testBridgeDateTimeUsesLocalTimeZone() throws {
    guard let shanghai = TimeZone(identifier: "Asia/Shanghai") else {
        throw RegressionFailure.assertion("测试环境缺少 Asia/Shanghai 时区")
    }
    try require(
        BridgeDateTimeFormat.localShort("2026-09-13T04:10:00.000Z", timeZone: shanghai) == "09/13 12:10",
        "UTC 时间必须转换为控制台所在时区"
    )
    try require(
        BridgeDateTimeFormat.localShort("2026-09-13T04:10:00Z", timeZone: shanghai) == "09/13 12:10",
        "无毫秒 ISO 时间也必须正确转换"
    )
    try require(
        BridgeDateTimeFormat.localShort("invalid-time", timeZone: shanghai) == "invalid-time",
        "无法解析的旧数据应安全回退"
    )
}

private func testUsageReadModelsDistinguishMissingAndMeasuredData() throws {
    let decoder = JSONDecoder()
    let old = try decoder.decode(MemberMetrics.self, from: Data(#"{"completed":13,"failed":5,"timedOut":0}"#.utf8))
    try require(old.usage == nil && old.completed == 13, "旧版普通用户统计必须保留原有字段")

    let partial = try decoder.decode(MemberMetrics.self, from: Data(#"""
        {"completed":13,"failed":5,"timedOut":0,"usage":{"users":[],"incompleteTurnCount":2}}
        """#.utf8))
    try require(partial.usage?.users.isEmpty == true && partial.usage?.incompleteTurnCount == 2,
                "无法归属的回合应标为未完整采集")

    let members = try decoder.decode([MemberMetrics.Usage.User].self, from: Data(#"""
        [
            {"senderId":"user-a","displayName":" 验收同名 ","taskCount":1,"turnCount":1,"inputTokens":10,"cachedInputTokens":3,"outputTokens":2,"totalTokens":12},
            {"senderId":"user-b","displayName":"验收同名","taskCount":1,"turnCount":1,"inputTokens":10,"cachedInputTokens":3,"outputTokens":2,"totalTokens":12},
            {"senderId":"user-c","displayName":" ","taskCount":1,"turnCount":1,"inputTokens":10,"cachedInputTokens":3,"outputTokens":2,"totalTokens":12},
            {"senderId":"user-d","taskCount":1,"turnCount":1,"inputTokens":10,"cachedInputTokens":3,"outputTokens":2,"totalTokens":12}
        ]
        """#.utf8))
    try require(members.map(\.displayLabel) == ["验收同名", "验收同名", "user-c", "user-d"],
                "显示名缺失或空白时应沿用原 UserID")
    try require(members.map(\.id) == ["user-a", "user-b", "user-c", "user-d"], "同名账号应按 UserID 区分")

    let snapshot = try decoder.decode(CodexQuota.self, from: Data(#"""
        {"fetchedAt":"2026-12-07T05:44:22Z","windows":[
            {"limitId":"codex","window":"primary","usedPercent":57,"windowDurationMins":10080,"resetsAt":1797010303},
            {"limitId":"codex","window":"secondary","usedPercent":100}
        ]}
        """#.utf8))
    let primary = snapshot.windows.first
    let secondary = snapshot.windows.last
    try require(primary?.remainingPercent == 43 && primary?.title == "7 天额度", "额度窗口需显示剩余百分比与真实周期")
    try require(secondary?.remainingPercent == 0 && secondary?.resetsAt == nil && secondary?.id != primary?.id,
                "额度耗尽、重置时间缺失和多个窗口必须可区分")
    let reset = primary?.resetsAt.map { Date(timeIntervalSince1970: $0) }
    let shanghai = TimeZone(identifier: "Asia/Shanghai") ?? .gmt
    try require(reset.map { BridgeDateTimeFormat.localShort($0, timeZone: shanghai) } == "12/12 01:31",
                "额度重置时刻须按本机时区格式化")
}

private func json<T: Encodable>(_ value: T) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
}

private actor ScriptedClient: ControlRequesting {
    private var responses: [String: [JSONValue]]
    private var recorded: [JSONValue] = []
    private var heldCommands: Set<String> = []
    private var waiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    private var failures: [String: Error] = [:]

    init(responses: [String: [JSONValue]]) {
        self.responses = responses
    }

    func call(_ request: JSONValue) async throws -> JSONValue {
        guard let command = request.value(at: ["command"])?.stringValue else {
            throw ControlClientError.malformedResponse("测试请求缺少 command")
        }
        recorded.append(request)
        guard var queue = responses[command], !queue.isEmpty else {
            throw ControlClientError.operationFailed("测试未配置 \(command) 响应")
        }
        let response = queue.removeFirst()
        responses[command] = queue
        let failure = failures.removeValue(forKey: command)
        if heldCommands.contains(command) {
            // Deliberately ignore cancellation to test stale response protection.
            await withCheckedContinuation { waiters[command, default: []].append($0) }
        }
        if let failure { throw failure }
        return response
    }

    nonisolated func cancelActiveCalls() {}

    func requests(for command: String) -> [JSONValue] {
        recorded.filter { $0.value(at: ["command"])?.stringValue == command }
    }

    func hold(_ command: String, fail: Bool = false) {
        heldCommands.insert(command)
        if fail { failNext(command) }
    }

    // Leave the first read suspended so that a later request can finish first.
    func allowSubsequentCalls(afterHolding command: String) async throws {
        for _ in 0..<200 {
            if waiters[command]?.count == 1 {
                heldCommands.remove(command)
                return
            }
            try await Task.sleep(for: .milliseconds(5))
        }
        release(command)
        throw RegressionFailure.assertion("未截获预期的 \(command) 请求")
    }

    func failNext(_ command: String, message: String? = nil) {
        failures[command] = ControlClientError.operationFailed(message ?? "simulated request failure")
    }

    func failNext(_ command: String, with error: Error) {
        failures[command] = error
    }

    func release(_ command: String) {
        heldCommands.remove(command)
        let pending = waiters.removeValue(forKey: command) ?? []
        pending.forEach { $0.resume() }
    }
}

private func config(revision: Int, fileAckMs: Int = 30_000) -> JSONValue {
    .object([
        "schemaVersion": .number(10),
        "revision": .number(Double(revision)),
        "updatedAt": .string("2026-09-12T00:00:00.000Z"),
        "installationId": .string("test-installation"),
        "stateDir": .string("/tmp/bridge-state"),
        "members": .object(["enabled": .bool(true), "model": .null, "reasoningEffort": .null,
            "sharing": .object(["skills": .object([:]), "tools": .object([:]), "skillRoot": .null, "readOnlyRoots": .array([]),
                                "readAttachments": .bool(true), "createFiles": .bool(true), "publicSearch": .bool(false)])]),
        "codex": .object([
            "binary": .string("/usr/bin/true"),
            "turnTimeoutMs": .number(1_800_000),
        ]),
        "wecom": .object([
            "proactiveSend": .bool(false),
            "fileAckTimeoutMs": .number(Double(fileAckMs)),
            "inlineMaxBytes": .number(20_480),
            "streamMaxLifetimeMs": .number(300_000),
        ]),
        "limits": .object(["followUpTtlMs": .number(86_400_000)]),
        "inputBatch": .object([
            "enabled": .bool(false),
            "quietWindowMs": .number(5_000),
            "hardWindowMs": .number(20_000),
            "mediaWaitMs": .number(30_000),
            "maxItems": .number(20),
        ]),
    ])
}

private func service(revision: Int, loginAutoStartEnabled: Bool? = true, running: Bool = true, ready: Bool = true, lifecycle: String? = nil) -> ServiceStatus {
    ServiceStatus(
        lifecycle: lifecycle,
        launchAgentInstalled: true,
        launchAgentLoaded: true,
        loginAutoStartEnabled: loginAutoStartEnabled,
        runtime: RuntimeStatus(
            running: running,
            ready: ready,
            pid: 42,
            startedAt: nil,
            readyAt: nil,
            runtimeVersion: "2.1.0",
            configRevision: revision,
            defaultModel: nil,
            defaultReasoningEffort: nil,
            wecomEnabled: true,
            proactiveSend: false,
            tasks: RuntimeTaskSummary(
                totalTasks: 0,
                queuedTasks: 0,
                activeTasks: 0,
                pendingOutbox: 0,
                waitingInput: 0
            ),
            inputBatches: RuntimeInputBatchSummary(
                enabled: false,
                quietWindowMs: 5_000,
                hardWindowMs: 20_000,
                mediaWaitMs: 30_000,
                maxItems: 20,
                open: 0,
                waitingMedia: 0,
                sealed: 0,
                failedLast24Hours: 0,
                interruptedLast24Hours: 0,
                healthIssues: 0
            ),
            messageOutput: .init(fileAckTimeoutMs: 30_000, activeFileAckTimeoutMs: nil, activeFileAckAdapter: nil,
                                 followUpTtlMs: 86_400_000, streamMaxLifetimeMs: 300_000, inlineMaxBytes: 20_480)
        )
    )
}

@MainActor
private func testLoginAutoStartUsesFixedActionsWithoutChangingRuntime() async throws {
    let digest = String(repeating: "a", count: 64)
    let initial = snapshot(config(revision: 1), digest: digest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
        "service": [
            try json(service(revision: 1, loginAutoStartEnabled: false)),
            try json(service(revision: 1, loginAutoStartEnabled: true)),
        ],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    await store.setLoginAutoStart(false)
    try require(store.snapshot?.service.loginAutoStartEnabled == false, "关闭操作必须采用后端回读状态")
    try require(store.snapshot?.service.runtime.running == true, "自启开关不得停止当前服务")

    await store.setLoginAutoStart(true)
    try require(store.snapshot?.service.loginAutoStartEnabled == true, "开启操作必须采用后端回读状态")
    let requests = await client.requests(for: "service")
    try require(requests.count == 2, "自启开关每次只能提交一个固定服务操作")
    try require(requests[0].value(at: ["action"])?.stringValue == "disable-login-autostart", "关闭必须使用固定路由键")
    try require(requests[1].value(at: ["action"])?.stringValue == "enable-login-autostart", "开启必须使用固定路由键")
    try require(store.notice?.message.contains("下次登录") == true, "完成提示必须明确生效边界")
}

private func snapshot(_ config: JSONValue, digest: String, revision: Int) -> ControlSnapshot {
    ControlSnapshot(config: config, digest: digest, service: service(revision: revision), contexts: nil, canApply: true)
}

private func inputBatchDiagnosticsSnapshot() -> InputBatchDiagnosticsSnapshot {
    InputBatchDiagnosticsSnapshot(
        capturedAt: "2026-09-13T06:10:00.000Z",
        summary: InputBatchDiagnosticSummary(
            open: 2,
            waitingMedia: 1,
            sealed: 1,
            failedLast24Hours: 1,
            interruptedLast24Hours: 0,
            healthIssues: 2
        ),
        healthy: false,
        issueCounts: InputBatchIssueCounts(
            openOverdue: 1,
            mediaOverdue: 0,
            sealedStale: 1,
            taskLinkMissing: 0,
            taskLinkDuplicate: 0,
            taskStatusMismatch: 0,
            inboundMultiBatch: 0
        ),
        entries: [
            InputBatchDiagnosticEntry(
                batchRef: "batch:4a2f8d90c123",
                scopeRef: "scope:9f0c87de4432",
                status: "OPEN",
                eventCount: 2,
                textPartCount: 1,
                attachmentCount: 1,
                ageMs: 25_000,
                statusAgeMs: 25_000,
                sealReason: nil,
                terminalReason: nil,
                taskLinkCount: 0,
                issues: ["OPEN_OVERDUE"]
            ),
        ]
    )
}

@MainActor
private func testRefreshPreservesDraftAndSurfacesConflict() async throws {
    let baseDigest = String(repeating: "a", count: 64)
    let externalDigest = String(repeating: "b", count: 64)
    let base = snapshot(config(revision: 1), digest: baseDigest, revision: 1)
    let external = snapshot(config(revision: 2, fileAckMs: 45_000), digest: externalDigest, revision: 2)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base), try json(base), try json(external)],
        "history": [try json([ConfigHistoryEntry]()), try json([ConfigHistoryEntry]()), try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    await store.refresh()
    try require(store.hasChanges, "同一正式配置上的同步必须保留草稿")
    try require(store.boolValue(["members", "sharing", "publicSearch"]), "同步后共享草稿不应丢失")
    try require(!store.draftConflict, "正式摘要未变化时不应产生冲突")

    await store.refresh()
    try require(store.draftConflict, "正式配置变化时必须显式标记冲突")
    try require(store.boolValue(["members", "sharing", "publicSearch"]), "冲突状态也必须保留原草稿")
    store.resetDraft()
    try require(!store.hasChanges && !store.draftConflict, "明确放弃后应采用最新正式配置")
    try require(!store.boolValue(["members", "sharing", "publicSearch"]), "放弃草稿后不应残留草稿权限")
    try require(store.revision == 2, "放弃草稿后应处于最新修订")
}

@MainActor
private func testSharingDraft() async throws {
    let pin = String(repeating: "a", count: 64)
    let key = "book/read"
    let first = SharingItem(kind: .tools, key: key, name: "read", source: "book", pluginId: nil,
        route: "native", pin: pin, requires: [], status: "原生", selected: false, verified: false)
    let denied = SharingItem(kind: .tools, key: "book/change", name: "change", source: "book", pluginId: nil,
        route: "unavailable", pin: nil, requires: [], status: "需要询问", selected: false, verified: false)
    let other = SharingItem(kind: .skills, key: "repo/read", name: "read", source: "repo", pluginId: nil,
        route: "explicit", pin: pin, requires: ["book"], status: "仅点名", selected: false, verified: false)
    let inventory = CapabilityInventory(capturedAt: "2026-12-13", sourceRevision: 1, sourceDigest: pin,
        items: [first, denied, other], warnings: [])
    let newPin = String(repeating: "b", count: 64)
    let replacement = SharingItem(kind: .tools, key: key, name: "read", source: "book", pluginId: nil,
        route: "native", pin: newPin, requires: [], status: "需要重新确认", selected: true, verified: false, review: "继承默认询问")
    let changed = CapabilityInventory(capturedAt: "2026-12-14", sourceRevision: 1, sourceDigest: pin,
        items: [replacement, denied, other], warnings: [])
    let base = config(revision: 1)
    let client = ScriptedClient(responses: ["snapshot": [try json(snapshot(base, digest: pin, revision: 1))],
        "history": [.array([])], "inventory": [try json(inventory), try json(changed)]])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.chooseShared([first], enabled: true)
    try require(!store.hasChanges, "尚未发现不能添加授权")
    store.setReadOnlyRoots(["/Example/B", "/Example/A", "/Example/B"])
    try require(store.readOnlyRoots == ["/Example/A", "/Example/B"] && store.hasChanges, "目录去重后仅修改草稿")
    store.setReadOnlyRoots([])
    try require(store.readOnlyRoots.isEmpty && !store.hasChanges, "可单独撤销目录共享")
    store.setSkillRoot("/tmp/skills")
    await store.refreshInventory()
    let scans = await client.requests(for: "inventory")
    try require(scans.first?.value(at: ["draft"]) == store.draft, "核对当前草稿")
    try require(store.inventoryIsCurrent, "应采用同一修订的清单")
    store.chooseShared([denied], enabled: true)
    try require(first.method == "原生直连" && inventory.missingDependencies(in: store.draft)[other.id] == ["book"], "只检查技能声明的来源")
    store.chooseShared([first], enabled: true, reconfirm: true)
    try require(SharingKind.tools.selections(store.draft).isEmpty, "重新确认不能新增共享")
    store.chooseShared([first], enabled: true)
    store.chooseShared([first], enabled: true)
    try require(SharingKind.tools.selections(store.draft) == [key: pin], "只添加明确选择且可核对的工具，不能顺带勾选依赖")
    try require(inventory.missingDependencies(in: store.draft).isEmpty, "原生工具独立可用，选择来源后技能依赖已满足")
    store.chooseShared([other], enabled: true)
    try require(SharingKind.skills.selections(store.draft) == [other.key: pin], "同名不同来源独立")
    try require(store.nonMessageDesignChangeCount == 3 && !store.canApplyMessageDesign, "共享项不参与对话设置的单独保存")
    try require(store.snapshot?.config == base, "保存前仅改变草稿")
    await store.refreshInventory()
    store.chooseShared([replacement], enabled: true)
    store.chooseShared([first], enabled: true, reconfirm: true)
    try require(SharingKind.tools.selections(store.draft) == [key: pin], "普通勾选或过期清单不得覆盖旧授权")
    try require(first.canSelectInBulk && !replacement.canSelectInBulk && replacement.canSelect, "单独核对的读取许可不可批量续期")
    store.chooseShared([replacement, replacement], enabled: true, reconfirm: true)
    try require(SharingKind.tools.selections(store.draft) == [key: pin], "批量操作不能确认单独许可")
    store.chooseShared([replacement], enabled: true, reconfirm: true)
    try require(SharingKind.tools.selections(store.draft) == [key: pin], "只剩一个可见项时也不能通过批量续期授权")
    store.confirmReviewedTool(replacement)
    try require(SharingKind.tools.selections(store.draft) == [key: newPin] && store.snapshot?.config == base,
        "明确复核只更新草稿中的原选项，仍需预览并应用")
    store.setSkillRoot(nil)
    try require(!store.inventoryIsCurrent, "来源变更后旧清单失效")
    let offline = store.sharedItems(.tools)
    try require(offline.count == 1 && !offline[0].canSelect, "失效工具仍保留在列表")
    store.chooseShared(offline, enabled: false)
    store.confirmReviewedTool(replacement)
    store.chooseShared([first], enabled: true)
    store.chooseShared(store.sharedItems(.skills), enabled: false)
    try require(!store.hasChanges, "允许离线撤销，不允许用旧清单新增")
}

@MainActor
private func testSharingCatalogAndBulkEdits() async throws {
    let pin = String(repeating: "a", count: 64), previous = String(repeating: "b", count: 64)
    var base = config(revision: 1)
    var items: [SharingItem] = []
    for (source, count, selected) in [("library", 54, 28), ("alpha", 23, 11), ("beta", 15, 6), ("gamma", 1, 0), ("skills", 22, 0)] {
        let kind = source == "skills" ? SharingKind.skills : .tools
        for index in 0..<count {
            let name = source == "library" && index < 11 ? "file_\(index)" : "read_\(index)"
            let key = source + "/" + name
            let chosen = index < selected && (source != "library" || index < 5)
                || source == "library" && (11..<34).contains(index)
            let review = source == "library" && [1, 5, 6, 7].contains(index)
            let blocked = source == "beta" || source == "alpha" && index == 22
            if chosen { base.setValue(.string(index == 1 ? previous : pin), at: kind.path + [key]) }
            items.append(SharingItem(kind: kind, key: key, name: name, source: source, pluginId: source + "@test",
                route: blocked ? "unavailable" : "native", pin: blocked ? nil : pin,
                requires: kind == .skills ? ["gamma"] : [], status: blocked ? "来源离线" : "原生",
                selected: chosen, verified: chosen && !blocked, review: review ? "须核实只读" : nil))
        }
    }
    let inventory = CapabilityInventory(capturedAt: "2026-12-17", sourceRevision: 1, sourceDigest: pin, items: items, warnings: [])
    let client = ScriptedClient(responses: ["snapshot": [try json(snapshot(base, digest: pin, revision: 1))],
        "history": [.array([])], "inventory": [try json(inventory), try json(inventory)]])
    let store = BridgeStore(client: client)
    await store.refresh()
    await store.refreshInventory()
    func catalog(_ query: SharingQuery = SharingQuery(), _ kind: SharingKind = .tools) -> SharingCatalog {
        SharingCatalog(kind: kind, items: store.sharedItems(kind), draft: store.draft, applied: store.snapshot?.config,
                       missing: inventory.missingDependencies(in: store.draft), access: nil, query: query)
    }
    let search = SharingQuery(search: " FiLe_ ")
    func plan(_ action: SharingBatch.Action) -> SharingBatch {
        SharingBatch(action, group: catalog(search).groups[0], generation: store.sharingGeneration)
    }
    let original = SharingKind.tools.selections(base)
    let all = catalog()
    try require(all.counts[.all] == 93 && all.selectedCount == 45 && all.sources.count == 4, "统计完整工具清单")
    let direct = catalog(SharingQuery(filter: .available))
    try require(!direct.groups.isEmpty && direct.groups.flatMap(\.rows).allSatisfy {
        $0.item.canSelect && !$0.needsReview && !$0.stale && !$0.failedCheck
    }, "直接选择筛选不包含失效、漂移或需单独确认的工具")
    try require(catalog(SharingQuery(filter: .available), .skills).groups.isEmpty, "缺依赖技能不能标为可直接选")
    try require(all.groups.filter { $0.commonFailure != nil }.map(\.id) == ["beta"], "只合并整组同原因的失败")
    try require(catalog(SharingQuery(filter: .dependency), .skills).counts[.dependency] == 22, "按草稿计算技能依赖")
    let result = catalog(search)
    try require(result.counts[.all] == 11 && result.counts[.manual] == 4 && result.selectedCount == 5
        && result.groups.first?.total == 54 && result.groups.first?.selectedCount == 28, "筛选不改变组总数")
    let matched = catalog(SharingQuery(source: "library", filter: .abnormal, selectedOnly: true))
    try require(matched.groups[0].rows.count == 1 && matched.groups[0].targets(.renew).isEmpty,
                "来源、已选和异常取交集，需单独确认的变更不能批量更新")
    let add = plan(.add)
    try require(add.targets.map(\.item.name) == ["file_8", "file_9", "file_10"] && add.skippedSummary == "5 项已选 · 3 项需单独确认",
                "添加仅含本来源匹配的全部普通未选项")
    let alpha = catalog(SharingQuery(source: "alpha")).groups[0]
    let available = SharingBatch(.add, group: alpha, generation: store.sharingGeneration)
    try require(available.targets.count == 11 && available.skippedSummary == "11 项已选 · 1 项不可用",
                "批量确认解释已选和不可用的跳过数量")
    try require(catalog(SharingQuery(search: "范围已变更", source: "alpha")).counts[.all] == 1,
                "能够按界面实际显示的异常状态搜索")
    let renew = SharingBatch(.renew, group: alpha, generation: store.sharingGeneration)
    try require(renew.targets.map(\.item.key) == ["alpha/read_1"] && store.applySharingBatch(renew)
        && catalog().selectedCount == 45 && store.sharingChanges.updated == 1 && store.lastSharingAddition.isEmpty,
        "重新确认只更新本来源已选的普通项，不变更数量或开放撤销")
    store.resetDraft()
    let currentAdd = plan(.add)
    try require(store.applySharingBatch(currentAdd) && catalog().selectedCount == 48 && store.sharingChanges.added == 3,
                "批量添加保留原选择")
    let remove = plan(.remove)
    try require(remove.targets.count == 8 && remove.targets.filter { $0.applied != nil }.count == 5, "明确区分批量移除与撤销新增")
    store.undoSharingAddition()
    try require(store.draft == base && !store.applySharingBatch(remove) && !store.applySharingBatch(currentAdd), "撤销仅恢复本次新增，过期确认失效")
    try require(store.applySharingBatch(plan(.add)) && store.applySharingBatch(plan(.remove)), "明确确认后可以移除匹配的全部已选项")
    store.undoSharingAddition()
    try require(SharingKind.tools.selections(store.draft) == original.filter { !$0.key.contains("file_") }
        && catalog().selectedCount == 40 && catalog().counts[.changed] == 5 && store.sharingChanges.removed == 5,
        "跨来源隔离，移除不能通过撤销恢复授权")
    store.resetDraft()
    try require(store.applySharingBatch(plan(.add)), "允许重新添加可批量选择的项")
    let beforeRefresh = plan(.remove)
    await store.refreshInventory()
    store.undoSharingAddition()
    try require(!store.applySharingBatch(beforeRefresh) && catalog().selectedCount == 48, "刷新同一清单也须丢弃旧确认与撤销")
    store.resetDraft()
    try require(store.applySharingBatch(plan(.add)), "新批次可用")
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    store.undoSharingAddition()
    store.setString(["members", "model"], value: "sample")
    try require(catalog().selectedCount == 48 && store.lastSharingAddition.isEmpty, "后续编辑使撤销失效")
    try require(store.sharingChanges == (5, 3, 0, 1, 1), "按正式配置区分新增、更新和其他设置")
    store.resetDraft()
    try require(store.inventoryIsCurrent, "重置无关编辑保留清单")
    store.setReadOnlyRoots(["/Example/Shared"])
    try require(!store.inventoryIsCurrent, "共享目录变化后不可沿用旧的技能核验结果")
    store.resetDraft()
    store.setSkillRoot("/tmp/sample")
    let offline = catalog(SharingQuery(source: "alpha")).groups[0]
    try require(offline.targets(.add).isEmpty && store.applySharingBatch(SharingBatch(.remove, group: offline,
        generation: store.sharingGeneration)), "无清单时只允许移除已有选择")
    try require(catalog(SharingQuery(filter: .changed)).groups.first?.rows.count == 11 && store.snapshot?.config == base,
                "离线移除仍能核对，正式配置不变")
    print("AI Bridge · 93 tools / 22 skills · filtered batch, undo and stale confirmation verified")
}

@MainActor
private func testSharingRecoveryAndVerification() async throws {
    let pin = String(repeating: "a", count: 64), later = String(repeating: "b", count: 64)
    var base = config(revision: 1)
    base.setValue(.string(pin), at: SharingKind.tools.path + ["library/read"])
    base.setValue(.string(pin), at: SharingKind.skills.path + ["library/read"])
    base.setValue(.string(pin), at: SharingKind.skills.path + ["user/manual"])
    let items = [
        SharingItem(kind: .tools, key: "library/read", name: "read", source: "library", pluginId: nil,
                    route: "native", pin: pin, requires: [], status: "原生", selected: true, verified: true),
        SharingItem(kind: .skills, key: "library/read", name: "read", source: "library", pluginId: nil,
                    route: "native", pin: pin, requires: ["missing"], status: "缺少可用依赖", selected: true, verified: false),
        SharingItem(kind: .skills, key: "user/manual", name: "manual", source: "user", pluginId: nil,
                    route: "explicit", pin: pin, requires: [], status: "仅点名", selected: true, verified: true)
    ]
    let inventory = CapabilityInventory(capturedAt: "2026-12-17", sourceRevision: 1, sourceDigest: pin, items: items, warnings: [])
    let checked: JSONValue = .object(["checkedAt": .string("2026-12-17"), "tools": .array([.string("library/read")]),
        "skills": .array([]), "unavailable": .array([.string("library/read")]),
        "calls": .array([.object(["key": .string("library/read"), "at": .string("2026-12-16"), "completed": .bool(false)])])])
    let client = ScriptedClient(responses: [
        "snapshot": [try json(snapshot(base, digest: pin, revision: 1)),
                     try json(snapshot(config(revision: 2), digest: later, revision: 2))],
        "history": [.array([]), .array([])], "inventory": [.null, try json(inventory)], "memberAccess": [checked, checked],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    let before = store.draft
    await client.failNext("inventory", message: "未连接到本机来源")
    await store.refreshInventory()
    try require(store.inventoryRefreshWarning?.contains("未连接") == true && !store.inventoryIsCurrent && store.draft == before,
                "失败可重试，保留已有草稿")
    let offline = SharingCatalog(kind: .skills, items: store.sharedItems(.skills), draft: store.draft, applied: base,
                                 missing: [:], access: nil, query: SharingQuery())
    try require(offline.unavailableReasons.count == 2 && offline.groups.allSatisfy { $0.targets(.add).isEmpty },
                "全部离线时按来源汇总原因，不授权")
    await store.refreshInventory()
    try require(store.inventoryRefreshWarning == nil && store.inventoryIsCurrent && store.draft == before, "重试后清除提示")
    store.chooseShared([items[0]], enabled: false)
    store.chooseShared([items[2]], enabled: false)
    let access = try await store.readConsole("memberAccess", as: MemberAccess.self)
    let request = await client.requests(for: "memberAccess").first
    try require(request?.value(at: ["revision"])?.intValue == 1 && request?.value(at: ["draft"]) == nil,
                "正式核对只发已应用修订")
    try require(access.explicitSkills(in: items, applied: base) == ["user/manual"]
        && access.failedKeys(.skills, applied: base) == ["library/read"]
        && access.failedKeys(.tools, applied: base).isEmpty, "点名技能不误报，同键工具与技能分开定位")
    let tools = SharingCatalog(kind: .tools, items: store.sharedItems(.tools), draft: store.draft, applied: base,
                               missing: [:], access: access, query: SharingQuery())
    let row = tools.groups.first?.rows.first
    try require(row?.visible == true && row?.change == "待移除" && row?.lastCall?.completed == false && !store.canApply,
                "线程可见、最近调用和草稿各自独立")
    await client.hold("memberAccess")
    let outstanding = Task { try await store.readConsole("memberAccess", as: MemberAccess.self) }
    try await client.allowSubsequentCalls(afterHolding: "memberAccess")
    let draft = store.draft
    await store.refresh()
    await client.release("memberAccess")
    do {
        _ = try await outstanding.value
        throw RegressionFailure.assertion("旧修订核对结果不应覆盖新配置")
    } catch ControlClientError.operationFailed { }
    try require(store.draftConflict && store.draft == draft && !store.inventoryIsCurrent && !store.canApply,
                "有冲突时保留草稿、停用旧清单并阻止应用")
    store.resetDraft()
    try require(!store.draftConflict && !store.hasChanges && store.revision == 2, "显式放弃后使用新修订")
    print("AI Bridge · Sharing retry, official checks, explicit-only skills and conflict recovery verified")
}

@MainActor
private func testFirstToolReview() async throws {
    let base = config(revision: 1)
    let digest = String(repeating: "a", count: 64), pin = String(repeating: "b", count: 64)
    let row = SharingItem(kind: .tools, key: "book/lookup", name: "lookup", source: "book",
        pluginId: "book@personal", route: "native", pin: pin, requires: [], status: "需单独确认",
        selected: false, verified: false, review: "请先核实只读权限")
    let inventory = CapabilityInventory(capturedAt: "2026-12-17", sourceRevision: 1, sourceDigest: digest,
        items: [row], warnings: [])
    let client = ScriptedClient(responses: ["snapshot": [try json(snapshot(base, digest: digest, revision: 1))],
        "history": [.array([])], "inventory": [try json(inventory)]])
    let store = BridgeStore(client: client)
    await store.refresh()
    await store.refreshInventory()
    store.chooseShared([row], enabled: true)
    store.chooseShared([row], enabled: true, reconfirm: true)
    try require(!store.hasChanges && !row.canSelectInBulk, "首次授权不能通过普通选择或续期完成")
    store.confirmReviewedTool(row)
    guard var candidate = store.draft else { throw RegressionFailure.assertion("缺少只读授权草稿") }
    try require(SharingKind.tools.selections(candidate) == [row.key: pin] && store.snapshot?.config == base,
                "逐项确认只写入草稿")
    candidate.setValue(.number(2), at: ["revision"])
    let change = ConfigChange(path: "/members/sharing/tools/book~1lookup", before: .null, after: .string(pin), risk: "high")
    let preview = ConfigPreview(currentRevision: 1, nextRevision: 2, currentDigest: digest, candidateDigest: pin,
        candidate: candidate, changes: [change], changeDigest: pin, configurationWarnings: [], inventoryWarnings: ["已核实只读"])
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await store.previewChanges()
    await client.failNext("apply")
    await store.applyChanges()
    for command in ["preview", "apply"] {
        let request = await client.requests(for: command).first
        try require(request?.value(at: ["reviewedToolPins"]) == .array([.string(pin)])
                    && request?.value(at: ["draft", "reviewedToolPins"]) == nil, "单独确认随预览、应用传递，不进入正式配置")
    }
    store.chooseShared([row], enabled: false)
    try require(!store.hasChanges, "撤销后回到空授权")
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    await client.failNext("preview")
    await store.previewChanges()
    let last = await client.requests(for: "preview").last
    try require(last?.value(at: ["reviewedToolPins"]) == .array([]), "撤销后清除逐项确认")
}

@MainActor
private func testConsoleSettings() async throws {
    var base = config(revision: 7)
    base.setValue(.bool(true), at: ["members", "enabled"])
    base.setValue(.null, at: ["members", "model"])
    base.setValue(.null, at: ["members", "reasoningEffort"])
    base.setValue(.number(20_000), at: ["limits", "maxPromptChars"])
    base.setValue(.number(300_000), at: ["limits", "followUpTtlMs"])
    base.setValue(.number(14), at: ["retention", "artifactDays"])
    base.setValue(.number(5), at: ["limits", "maxAttachmentsPerTask"])
    let catalog: JSONValue = .array([.object([
        "id": .string("model-a"), "model": .string("alias-a"), "name": .string("A"),
        "isDefault": .bool(true), "efforts": .array([.string("low"), .string("high")]),
        "serviceTiers": .array([.object([
            "id": .string("priority"), "name": .string("Fast"), "description": .string("1.5x speed"),
        ])]),
    ])])
    let client = ScriptedClient(responses: [
        "snapshot": [try json(snapshot(base, digest: String(repeating: "a", count: 64), revision: 7))],
        "history": [.array([])], "modelCatalog": [catalog],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    let models = try await store.readConsole("modelCatalog", as: [ConsoleModel].self)
    let requests = await client.requests(for: "modelCatalog")
    try require(requests.first?.value(at: ["revision"])?.intValue == 7 && !store.hasChanges, "读取清单绑定修订，不能改写草稿")
    try require(models.count == 1 && models[0].matches("ALIAS-A"), "模型别名应匹配实际标识")
    let a = models[0]
    try require(a.fastTier?.description == "1.5x speed", "快速档需读取模型目录说明")
    let b = ConsoleModel(id: "b", model: "b", name: "B", isDefault: false, efforts: ["low"], serviceTiers: [])
    let legacy = try JSONDecoder().decode(ConsoleModel.self, from: Data(
        #"{"id":"legacy","model":"legacy","name":"Legacy","isDefault":false,"efforts":[]}"#.utf8
    ))
    try require(legacy.serviceTiers == nil, "旧清单可以省略速度档位")
    store.selectModel(a)
    store.selectEffort("high", model: a)
    store.selectModel(a)
    try require(store.stringValue(["members", "reasoningEffort"]) == "high", "兼容档位应保留")
    try require(store.draft?.value(at: ["members", "serviceTier"]) == nil, "原配置默认跟随 Codex")
    store.selectServiceTier("priority", model: a)
    store.selectModel(legacy)
    try require(store.stringValue(["members", "serviceTier"]) == "priority", "缺少清单信息时应保留速度设置")
    store.selectModel(a)
    store.selectEffort("high", model: a)
    store.selectModel(b)
    try require(store.draft?.value(at: ["members", "reasoningEffort"]) == .null, "切换至不兼容模型时清空旧档位")
    try require(store.stringValue(["members", "serviceTier"]) == "default", "新模型没有快速档时恢复标准")
    store.selectEffort("high", model: b)
    store.selectEffort("high", model: a)
    store.selectServiceTier("priority", model: b)
    store.selectServiceTier("priority", model: a)
    try require(store.stringValue(["members", "reasoningEffort"]).isEmpty, "拒绝已过期模型和不支持的档位")
    try require(store.stringValue(["members", "serviceTier"]) == "default", "拒绝已过期模型和未提供的快速档")
    store.selectModel(a)
    store.selectEffort("low", model: a)
    store.selectServiceTier("priority", model: a)
    try require(store.draft?.value(at: ["codex"]) == base.value(at: ["codex"]), "私聊设置不应改写运行设置")
    try require(store.stringValue(["members", "serviceTier"]) == "priority", "私聊统一使用已选速度档位")
    store.selectModel(nil)
    try require(store.stringValue(["members", "serviceTier"]) == "default", "跟随模型默认时不能保留快速档草稿")
    store.selectServiceTier("", model: nil)
    try require(store.draft?.value(at: ["members", "serviceTier"]) == nil, "跟随 Codex 应移除速度覆盖")
    try require(store.draft == base, "模型、推理和速度恢复默认后应还原原有私聊字段")
    try require(store.snapshot?.config == base, "所有速度变更仅修改草稿")

    store.resetDraft()
    try require(store.maxConcurrentUsers == 3, "缺少人数设置时按 3 人显示")
    store.maxConcurrentUsers = 8
    try require(store.maxConcurrentUsers == 8 && store.nonMessageDesignChangeCount == 1 &&
                store.snapshot?.config == base, "人数只影响执行设置草稿")
    store.maxConcurrentUsers = 3
    try require(!store.hasChanges && store.draft == base, "调回默认值时保留原文件格式")
    try require(store.artifactRetentionRange == 1...365, "生成文件保留期由文件设置独立控制")
    for (key, value) in [("maxPromptChars", 30000), ("maxAttachmentsPerTask", 4)] {
        store.setInt(["limits", key], value: value)
    }
    try require(store.canApplyMessageDesign && store.messageDesignChangeCount == 2, "输入和附件参与消息草稿")
    store.setInt(["limits", "followUpTtlMs"], value: 600000)
    try require(store.canApplyMessageDesign && store.messageDesignChangeCount == 3, "追问有效期属于对话设置")
    store.setInt(["limits", "maxQueuedTasks"], value: 8)
    store.setInt(["retention", "artifactDays"], value: 21)
    try require(!store.canApplyMessageDesign && store.nonMessageDesignChangeCount == 2, "队列和保留期不能夹带应用")
    store.resetMessageDesignDraft()
    try require(store.messageDesignChangeCount == 0 && store.nonMessageDesignChangeCount == 2, "消息撤销不影响执行策略")
    try require(store.intValue(["limits", "followUpTtlMs"]) == 300_000, "对话撤销须恢复追问有效期")
    try require(store.intValue(["retention", "artifactDays"]) == 21, "消息撤销须保留文件期限草稿")
}

private func testConfigChangePresentationUsesProductLanguageAndSafeFallback() throws {
    let reception = ConfigChange(path: "/members/enabled", before: .bool(true), after: .bool(false), risk: "high")
    let location = ConfigChangePresenter.presentation(for: reception, candidate: nil)
    try require(location.context == "系统设置 · 企微与服务", "接收私聊消息的预览应指向当前设置入口")

    let access = ConfigChange(path: "/members/sharing/tools/handbook~1read", before: .null, after: .string("digest"), risk: "high")
    let sharing = ConfigChangePresenter.presentation(for: access, candidate: nil)
    try require(sharing.title == "handbook/read" && sharing.section == .sharing && sharing.impact?.contains("私聊") == true, "权限预览展示来源、标识及影响")
    try require(sharing.beforeText == "未选择" && sharing.afterText == "已选择 · digest", "新增权限需明确标注")
    let renew = ConfigChange(path: access.path, before: .string("old"), after: .string("new"), risk: "high")
    let update = ConfigChangePresenter.presentation(for: renew, candidate: nil)
    try require(update.beforeText == "已选择 · old" && update.afterText == "重新确认 · new"
        && update.impact?.contains("来源账号") == true, "重新确认必须提示上游可见范围和摘要变化")
    let revoke = ConfigChange(path: access.path, before: .string("old"), after: .null, risk: "medium")
    try require(ConfigChangePresenter.presentation(for: revoke, candidate: nil).afterText == "撤销共享", "撤销不能写成复核")
    let change = ConfigChange(path: "/members/serviceTier", before: .null, after: .string("priority"), risk: "medium")
    let speed = ConfigChangePresenter.presentation(for: change, candidate: nil)
    try require(speed.title == "私聊速度档位" && speed.beforeText == "跟随 Codex" && speed.afterText == "快速", "预览速度档位")

    let activity = ConfigChange(path: "/wecom/fileAckTimeoutMs", before: .number(30_000), after: .number(60_000), risk: "low")
    let wait = ConfigChangePresenter.presentation(for: activity, candidate: nil)
    try require(wait.title == "文件回执等待" && wait.beforeText == "30 秒" && wait.afterText == "60 秒", "文件等待的旧值、新值和单位")
    let deadline = ConfigChange(path: "/limits/followUpTtlMs", before: .number(86_400_000), after: .number(3_600_000), risk: "low")
    let follow = ConfigChangePresenter.presentation(for: deadline, candidate: nil)
    try require(follow.beforeText == "24 小时" && follow.impact?.contains("释放执行名额") == true, "等待用户期间释放执行名额")

    let webSearch = ConfigChange(path: "/members/sharing/publicSearch", before: .bool(false), after: .bool(true), risk: "medium")
    let search = ConfigChangePresenter.presentation(for: webSearch, candidate: nil)
    try require(search.title == "联网搜索" && search.impact?.contains("普通私聊") == true &&
                search.impact?.contains("发到外部") == true && search.impact?.contains("/attachments only") == true, "说明同一私聊的检索范围和外发风险")
    let rpc = ConfigChange(path: "/codex/requestTimeoutMs", before: .number(30_000), after: .number(60_000), risk: "low")
    let communication = ConfigChangePresenter.presentation(for: rpc, candidate: nil)
    try require(communication.title == "通信请求超时" && communication.impact?.contains("Codex 和工具服务") == true, "区分通信等待与工具调用")

    let taskDeadline = ConfigChange(path: "/codex/turnTimeoutMs", before: .number(1_800_000), after: .number(3_600_000), risk: "medium")
    let taskDeadlinePresentation = ConfigChangePresenter.presentation(for: taskDeadline, candidate: nil)
    try require(taskDeadlinePresentation.context == "全局执行设置" && taskDeadlinePresentation.title == "单次对话时限", "执行上限应使用与引擎与模型页一致的名称")
    let capacity = ConfigChange(path: "/limits/maxConcurrentUsers", before: .number(3), after: .number(8), risk: "low")
    let users = ConfigChangePresenter.presentation(for: capacity, candidate: nil)
    try require(users.context == "全局执行设置" && users.title == "同时处理人数" &&
                users.beforeText == "3 人" && users.afterText == "8 人", "变更预览按人数显示，不与排队上限混淆")
    for field in ["attachmentDays", "artifactDays"] {
        let path = "/retention/" + field
        let shorter = ConfigChange(path: path, before: .number(14), after: .number(7), risk: "high")
        let longer = ConfigChange(path: path, before: .number(7), after: .number(14), risk: "low")
        let row = ConfigChangePresenter.presentation(for: shorter, candidate: nil)
        try require(shorter.shortensFileRetention && !longer.shortensFileRetention, "仅在缩短保留期限时提示文件清理风险")
        try require(row.context.contains("会话与存储") && row.impact?.contains("无法恢复") == true, "预览应明确历史文件清理后果")
    }
    try require(taskDeadlinePresentation.beforeText == "30 分钟" && taskDeadlinePresentation.afterText == "1 小时", "单次 Codex 执行上限应优先使用小时表达")

    let quietWindow = ConfigChange(path: "/inputBatch/quietWindowMs", before: .number(5_000), after: .number(8_000), risk: "low")
    let quietWindowPresentation = ConfigChangePresenter.presentation(for: quietWindow, candidate: nil)
    try require(quietWindowPresentation.context == "输入合并 · 收集窗口", "输入合并时序应显示独立配置语境")
    try require(quietWindowPresentation.title == "静默等待", "输入合并字段应使用产品语言")
    try require(quietWindowPresentation.beforeText == "5 秒" && quietWindowPresentation.afterText == "8 秒", "输入合并时序应显示易读单位")
    try require(quietWindowPresentation.impact?.contains("重新计时") == true, "输入合并关键时序应解释行为影响")
    try require(quietWindowPresentation.isKnownField, "输入合并字段不得退化为未知配置")

    let proactive = ConfigChange(path: "/wecom/proactiveSend", before: .bool(false), after: .bool(true), risk: "high")
    let prioritized = ConfigChangePresenter.prioritized(
        ConfigChangePresenter.presentations(for: [activity, proactive], candidate: nil)
    )
    try require(prioritized.first?.path == "/wecom/proactiveSend", "高风险授权变化必须优先展示")
    try require(prioritized.first?.beforeText == "关闭" && prioritized.first?.afterText == "开启", "布尔值应转换为开关语义")

    let directory = ConfigChange(path: "/members/sharing/readOnlyRoots/0", before: .null, after: .string("/Example/Work"), risk: "high")
    let folder = ConfigChangePresenter.presentation(for: directory, candidate: nil)
    try require(folder.title == "共享只读目录" && folder.section == .sharing && folder.afterText.contains("Work"), "预览必须说明具体共享目录")
    try require(folder.impact?.contains("隐藏文件") == true && folder.impact?.contains("所有私聊成员") == true, "预览应说明全目录可读范围和受众")
    let skill = ConfigChange(path: "/members/sharing/skills/user~1visualize", before: .null, after: .string("abc"), risk: "high")
    let shown = ConfigChangePresenter.presentation(for: skill, candidate: nil)
    try require(shown.title == "user/visualize" && shown.impact?.contains("技能") == true, "授权预览展示技能的来源与影响")

    let unknown = ConfigChange(path: "/future/newOption", before: .number(1), after: .number(2), risk: "low")
    let unknownPresentation = ConfigChangePresenter.presentation(for: unknown, candidate: nil)
    try require(!unknownPresentation.isKnownField, "未知字段必须显式标记并保留兜底")
    try require(unknownPresentation.path == unknown.path, "未知字段不得丢失技术路径")
    try require(unknownPresentation.beforeText == "1" && unknownPresentation.afterText == "2", "未知字段仍应显示真实旧值和新值")

    let attachmentHost = ConfigChange(
        path: "/wecom/trustedAttachmentHostSuffixes/1",
        before: .string("old.example.com"),
        after: .string("new.example.com"),
        risk: "low"
    )
    let attachmentHostPresentation = ConfigChangePresenter.presentation(for: attachmentHost, candidate: nil)
    try require(attachmentHostPresentation.title == "可信附件域名 #2", "已知数组子项应显示名称和序号")
    try require(attachmentHostPresentation.isKnownField, "已知数组子项不得退化为未知字段")

    let environment = ConfigChange(
        path: "/codex/environmentPassthrough/0",
        before: .null,
        after: .string("HTTP_PROXY"),
        risk: "medium"
    )
    let environmentPresentation = ConfigChangePresenter.presentation(for: environment, candidate: nil)
    try require(environmentPresentation.title == "环境变量透传 #1", "环境变量数组子项应显示可读名称")
    try require(environmentPresentation.afterText == "HTTP_PROXY", "数组子项必须保留实际配置值")
}

@MainActor
private func testMessageDesignerScopedDraftAccountingAndUndo() async throws {
    let digest = String(repeating: "a", count: 64)
    let initial = snapshot(config(revision: 1), digest: digest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    try require(store.draftChangeCount == 0, "新草稿不应包含变更")
    try require(store.messageDesignChangeCount == 0, "新草稿不应包含消息设计变更")
    try require(!store.canApplyMessageDesign, "没有消息设计变更时不得应用")

    store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
    store.setInt(["wecom", "inlineMaxBytes"], value: 20_400)
    store.setInt(["wecom", "streamMaxLifetimeMs"], value: 370_000)
    store.setBool(["wecom", "proactiveSend"], value: true)
    store.setInt(["limits", "followUpTtlMs"], value: 3_600_000)
    store.setInt(["inputBatch", "quietWindowMs"], value: 2_000)
    try require(store.draftChangeCount == 6, "文件等待、发送授权、追问、连续输入、长正文和回复窗口")
    try require(store.messageDesignChangeCount == 6, "本页的六个变更都应归入消息设计范围")
    try require(store.nonMessageDesignChangeCount == 0, "消息设计变更不应被误报为其他页面草稿")
    try require(store.canApplyMessageDesign, "只有消息设计草稿时应允许进入预览确认")

    await store.applyMessageDesignChanges()
    try require(store.preview == nil && store.errorMessage?.contains("预览并应用") == true, "尚未完成预览时保留草稿并指向现有预览入口")
    try require(store.messageDesignChangeCount == 6, "应用前置条件失败必须保留输入")

    store.setInt(["codex", "turnTimeoutMs"], value: 3_600_000)
    try require(store.draftChangeCount == 7, "单次 Codex 执行上限应形成独立的执行策略草稿")
    try require(store.messageDesignChangeCount == 6, "执行策略不得增加消息设计计数")
    try require(store.nonMessageDesignChangeCount == 1, "单次 Codex 执行上限不得归入消息设计范围")
    try require(!store.canApplyMessageDesign, "不得从消息设计页夹带执行策略变更")

    store.setString(["members", "sharing", "skillRoot"], value: "Bridge renamed elsewhere")
    try require(store.draftChangeCount == 8, "全局草稿计数应包含其他页面变更")
    try require(store.messageDesignChangeCount == 6, "其他页面变更不得增加消息设计计数")
    try require(store.nonMessageDesignChangeCount == 2, "应显式识别执行限制和项目页面草稿")
    try require(!store.canApplyMessageDesign, "不得把其他页面草稿静默混入消息设计应用")

    store.resetMessageDesignDraft()
    try require(store.messageDesignChangeCount == 0, "撤销消息修改应清空消息设计草稿")
    try require(store.nonMessageDesignChangeCount == 2, "撤销消息修改应保留执行限制和项目页面草稿")
    try require(store.stringValue(["members", "sharing", "skillRoot"]) == "Bridge renamed elsewhere", "撤销消息修改不得覆盖其他页面输入")
    try require(store.intValue(["wecom", "fileAckTimeoutMs"]) == 30_000, "恢复文件回执等待")
    try require(store.intValue(["wecom", "inlineMaxBytes"]) == 20_480, "恢复长正文阈值")
    try require(store.intValue(["wecom", "streamMaxLifetimeMs"]) == 300_000, "恢复回复窗口")
    try require(!store.boolValue(["wecom", "proactiveSend"]), "撤销消息修改应恢复独立发送授权")
    try require(store.intValue(["limits", "followUpTtlMs"]) == 86_400_000, "恢复追问有效期")
    try require(store.intValue(["codex", "turnTimeoutMs"]) == 3_600_000, "撤销消息修改不得覆盖单次 Codex 执行上限")
}

@MainActor
private func testMessageOutputValidatesFileAndFollowUpWait() async throws {
    let digest = String(repeating: "a", count: 64)
    let initial = snapshot(config(revision: 1), digest: digest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    for value in [4_999, 5_001, 5_500, 120_001, 0] {
        store.setInt(["wecom", "fileAckTimeoutMs"], value: value)
        try require(store.messageOutputValidationMessage(for: .fileAcknowledgement) != nil && !store.canApplyMessageDesign,
                    "回执等待必须为范围内的整数秒")
    }
    for value in [5_000, 120_000, 31_000] {
        store.setInt(["wecom", "fileAckTimeoutMs"], value: value)
        try require(store.messageOutputConfigurationIssues.isEmpty && store.canApplyMessageDesign, "合法文件等待应可预览")
    }
    for value in [4_095, 20_481] {
        store.setInt(["wecom", "inlineMaxBytes"], value: value)
        try require(store.messageOutputValidationMessage(for: .inlineLimit) != nil && !store.canApplyMessageDesign, "长正文阈值须校验")
    }
    for value in [4_096, 20_480, 20_400] {
        store.setInt(["wecom", "inlineMaxBytes"], value: value)
        try require(store.messageOutputConfigurationIssues.isEmpty && store.canApplyMessageDesign, "合法阈值应可预览")
    }
    for value in [59_000, 123_456, 571_000] {
        store.setInt(["wecom", "streamMaxLifetimeMs"], value: value)
        try require(store.messageOutputValidationMessage(for: .streamWindow) != nil && !store.canApplyMessageDesign, "收口时间须校验")
    }
    for value in [60_000, 570_000, 87_000] {
        store.setInt(["wecom", "streamMaxLifetimeMs"], value: value)
        try require(store.messageOutputConfigurationIssues.isEmpty && store.canApplyMessageDesign, "合法窗口应可预览")
    }
    for value in [59_999, 604_800_001] {
        store.setInt(["limits", "followUpTtlMs"], value: value)
        try require(store.messageOutputValidationMessage(for: .followUp) != nil && !store.canApplyMessageDesign, "追问时限须校验")
    }
}

@MainActor
private func testInputBatchValidationAndScopedUndo() async throws {
    let digest = String(repeating: "a", count: 64)
    let initial = snapshot(config(revision: 1), digest: digest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    store.setBool(["inputBatch", "enabled"], value: true)
    store.setInt(["inputBatch", "quietWindowMs"], value: 10_000)
    store.setInt(["inputBatch", "hardWindowMs"], value: 5_000)
    try require(store.inputBatchConfigurationIssues.contains(where: { $0.field == .quietWindow }), "静默等待不短于硬上限时必须标记静默字段")
    try require(store.inputBatchConfigurationIssues.contains(where: { $0.field == .hardWindow }), "静默等待不短于硬上限时必须标记硬上限字段")
    try require(!store.canApplyMessageDesign, "非法输入合并时序不得进入应用流程")

    store.setInt(["inputBatch", "hardWindowMs"], value: 20_000)
    store.setInt(["inputBatch", "mediaWaitMs"], value: 121_000)
    store.setInt(["inputBatch", "maxItems"], value: 1)
    try require(store.inputBatchValidationMessage(for: .mediaWait)?.contains("1–120 秒") == true, "附件等待超限应给出字段级范围说明")
    try require(store.inputBatchValidationMessage(for: .maxItems)?.contains("2–50 条") == true, "最大消息数超限应给出字段级范围说明")

    store.setInt(["inputBatch", "mediaWaitMs"], value: 45_000)
    store.setInt(["inputBatch", "maxItems"], value: 24)
    try require(store.inputBatchConfigurationIssues.isEmpty, "合法输入合并配置不应残留校验错误")
    try require(store.messageDesignChangeCount == 4, "输入合并四个叶子修改都应归入消息设置范围")
    try require(store.canApplyMessageDesign, "只有合法输入合并草稿时应允许预览")

    store.setInt(["codex", "turnTimeoutMs"], value: 3_600_000)
    try require(store.nonMessageDesignChangeCount == 1, "执行上限仍应属于其他页面草稿")
    store.resetMessageDesignDraft()
    try require(!store.boolValue(["inputBatch", "enabled"]), "撤销消息修改应恢复输入合并开关")
    try require(store.intValue(["inputBatch", "quietWindowMs"]) == 5_000, "撤销消息修改应恢复静默等待")
    try require(store.intValue(["inputBatch", "mediaWaitMs"]) == 30_000, "撤销消息修改应恢复附件等待")
    try require(store.intValue(["inputBatch", "maxItems"]) == 20, "撤销消息修改应恢复最大消息数")
    try require(store.intValue(["codex", "turnTimeoutMs"]) == 3_600_000, "撤销消息修改不得覆盖其他页面草稿")
}

@MainActor
private func testInputBatchApplyUsesPreviewAndVerifiedReadback() async throws {
    let baseDigest = String(repeating: "a", count: 64)
    let previewDigest = String(repeating: "d", count: 64)
    let appliedDigest = String(repeating: "f", count: 64)
    let changeDigest = String(repeating: "e", count: 64)
    let initial = snapshot(config(revision: 1), digest: baseDigest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    store.setBool(["inputBatch", "enabled"], value: true)
    guard var candidate = store.draft else { throw RegressionFailure.assertion("缺少输入合并草稿") }
    candidate.setValue(.number(2), at: ["revision"])
    candidate.setValue(.string("2026-09-13T06:20:00.000Z"), at: ["updatedAt"])
    let change = ConfigChange(path: "/inputBatch/enabled", before: .bool(false), after: .bool(true), risk: "low")
    let preview = ConfigPreview(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: previewDigest,
        candidate: candidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: []
    )
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await store.previewChanges()
    try require(store.canApplyMessageDesign, "后端预览确认后输入合并草稿应可应用")
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await client.failNext("preview")
    await store.previewChanges()
    try require(store.errorMessage != nil && store.preview == nil && !store.canApply, "重新预览失败时不得沿用之前的确认清单")
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await client.hold("preview")
    let stalePreview = Task { await store.previewChanges() }
    try await client.allowSubsequentCalls(afterHolding: "preview")
    store.setInt(["inputBatch", "maxItems"], value: 10)
    await client.release("preview")
    await stalePreview.value
    try require(store.preview == nil && !store.canApply, "晚到的预览不得用于已编辑的新草稿")
    store.setInt(["inputBatch", "maxItems"], value: 20)
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await store.previewChanges()

    let result = ConfigApplyResult(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: appliedDigest,
        candidate: candidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: [],
        applied: true,
        serviceRestarted: true,
        backupFile: "config-r1.json"
    )
    await client.enqueueForTest(command: "apply", value: try json(result))
    await client.enqueueForTest(command: "snapshot", value: try json(snapshot(candidate, digest: appliedDigest, revision: 2)))
    await client.enqueueForTest(command: "history", value: try json([ConfigHistoryEntry]()))
    await store.applyMessageDesignChanges()

    try require(store.errorMessage == nil, "输入合并应用并回读一致时不应报错")
    try require(store.revision == 2 && !store.hasChanges, "输入合并必须在正式配置回读成功后才清理草稿")
    try require(store.snapshot?.config.value(at: ["inputBatch", "enabled"])?.boolValue == true, "正式回读应包含已启用的输入合并配置")
    let applyRequests = await client.requests(for: "apply")
    try require(applyRequests.count == 1, "输入合并应用只能提交一次配置写入")
    try require(applyRequests[0].value(at: ["confirmedChangeDigest"])?.stringValue == changeDigest, "应用必须绑定用户已确认的变更摘要")
}

@MainActor
private func testInputBatchDiagnosticsRefreshAndFailurePreservesSnapshot() async throws {
    let digest = String(repeating: "a", count: 64)
    let initial = snapshot(config(revision: 1), digest: digest, revision: 1)
    let diagnostics = inputBatchDiagnosticsSnapshot()
    let client = ScriptedClient(responses: [
        "snapshot": [try json(initial)],
        "history": [try json([ConfigHistoryEntry]())],
        "inputBatchDiagnostics": [try json(diagnostics), try json(diagnostics)],
    ])
    let store = BridgeStore(client: client)

    await store.refresh()
    await store.refreshInputBatchDiagnostics()
    try require(store.inputBatchDiagnostics?.summary.healthIssues == 2, "诊断刷新应读取输入批次健康汇总")
    try require(store.inputBatchDiagnostics?.entries.first?.batchRef == "batch:4a2f8d90c123", "诊断详情只保存脱敏批次引用")
    try require(store.inputBatchDiagnosticsError == nil && store.errorMessage == nil, "成功刷新不应残留错误")
    let successRequests = await client.requests(for: "inputBatchDiagnostics")
    try require(successRequests.count == 1, "诊断刷新应只发起一次请求")
    try require(successRequests[0].value(at: ["limit"])?.intValue == 50, "App 诊断明细应使用受控条数上限")
    let operationId = successRequests[0].value(at: ["operationId"])?.stringValue
    try require(operationId.flatMap(UUID.init(uuidString:)) != nil, "诊断请求必须携带可关联的 operationId")

    await client.failNext("inputBatchDiagnostics")
    await store.refreshInputBatchDiagnostics()
    try require(store.inputBatchDiagnostics?.capturedAt == diagnostics.capturedAt, "刷新失败必须保留上一次有效诊断快照")
    try require(store.inputBatchDiagnosticsError?.contains("simulated request failure") == true, "诊断区域应显示本次读取失败")
    try require(store.errorMessage?.contains("simulated request failure") == true, "全局错误也应反映失败操作")
    try require(store.activeOperation == nil, "诊断失败后操作状态必须正常收敛")
}

@MainActor
private func testApplyAcceptsFreshCandidateDigestWithVerifiedReadback() async throws {
    let baseDigest = String(repeating: "a", count: 64)
    let previewCandidateDigest = String(repeating: "d", count: 64)
    let appliedCandidateDigest = String(repeating: "f", count: 64)
    let changeDigest = String(repeating: "e", count: 64)
    let baseConfig = config(revision: 1)
    let base = snapshot(baseConfig, digest: baseDigest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    guard var previewCandidate = store.draft else { throw RegressionFailure.assertion("缺少草稿") }
    previewCandidate.setValue(.number(2), at: ["revision"])
    previewCandidate.setValue(.string("2026-09-12T00:00:01.000Z"), at: ["updatedAt"])
    var appliedCandidate = previewCandidate
    appliedCandidate.setValue(.string("2026-09-12T00:00:02.000Z"), at: ["updatedAt"])
    let change = ConfigChange(path: "/members/sharing/publicSearch", before: .null, after: .bool(false), risk: "medium")
    let preview = ConfigPreview(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: previewCandidateDigest,
        candidate: previewCandidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: []
    )
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await store.previewChanges()
    try require(store.canApply, "非空且绑定基线的预览应允许应用")

    let result = ConfigApplyResult(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: appliedCandidateDigest,
        candidate: appliedCandidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: [],
        applied: true,
        serviceRestarted: true,
        backupFile: "config-r1.json"
    )
    let applied = snapshot(appliedCandidate, digest: appliedCandidateDigest, revision: 2)
    await client.enqueueForTest(command: "apply", value: try json(result))
    await client.enqueueForTest(command: "snapshot", value: try json(applied))
    await client.enqueueForTest(command: "history", value: try json([ConfigHistoryEntry]()))
    await store.applyChanges()

    try require(store.errorMessage == nil, "只有动态时间戳导致候选摘要变化时，回执与回读不应报错")
    try require(store.revision == 2 && !store.hasChanges, "只有回读验证成功后才应采用新修订")
    try require(store.lastApplyResult?.applied == true, "应保留后端应用回执")
}

@MainActor
private func testContradictoryApplyReceiptKeepsDraft() async throws {
    let baseDigest = String(repeating: "a", count: 64)
    let candidateDigest = String(repeating: "d", count: 64)
    let changeDigest = String(repeating: "e", count: 64)
    let base = snapshot(config(revision: 1), digest: baseDigest, revision: 1)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base)],
        "history": [try json([ConfigHistoryEntry]())],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.setBool(["members", "sharing", "publicSearch"], value: true)
    guard var candidate = store.draft else { throw RegressionFailure.assertion("缺少草稿") }
    candidate.setValue(.number(2), at: ["revision"])
    let change = ConfigChange(path: "/members/sharing/publicSearch", before: .null, after: .bool(false), risk: "medium")
    let preview = ConfigPreview(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: candidateDigest,
        candidate: candidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: []
    )
    let result = ConfigApplyResult(
        currentRevision: 1,
        nextRevision: 2,
        currentDigest: baseDigest,
        candidateDigest: candidateDigest,
        candidate: candidate,
        changes: [change],
        changeDigest: changeDigest,
        configurationWarnings: [],
        inventoryWarnings: [],
        applied: false,
        serviceRestarted: false,
        backupFile: nil
    )
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await client.enqueueForTest(command: "apply", value: try json(result))
    await store.previewChanges()
    await store.applyChanges()
    try require(store.hasChanges, "矛盾的无变更回执不得丢弃草稿")
    try require(store.revision == 1, "矛盾回执不得伪造修订推进")
    try require(store.errorMessage?.contains("无变更回执") == true, "矛盾回执必须向用户说明")
    try require(store.preview == nil && !store.canApply, "矛盾回执后旧预览不能再次应用")
}

private extension ScriptedClient {
    func enqueueForTest(command: String, value: JSONValue) {
        responses[command, default: []].append(value)
    }
}

private func emptyInventory(revision: Int, digest: String, capturedAt: String = "2026-09-12T00:00:00.000Z") -> CapabilityInventory {
    CapabilityInventory(capturedAt: capturedAt, sourceRevision: revision, sourceDigest: digest,
        items: [], warnings: [])
}

@MainActor
private func preparedApplyWithCatalog(_ scenario: String) async throws -> (BridgeStore, ScriptedClient) {
    let baseDigest = String(repeating: "a", count: 64)
    let appliedDigest = String(repeating: "f", count: 64)
    let changeDigest = String(repeating: "e", count: 64)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(snapshot(config(revision: 1), digest: baseDigest, revision: 1))],
        "history": [try json([ConfigHistoryEntry]())],
        "inventory": [try json(emptyInventory(revision: 1, digest: baseDigest))],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    await store.refreshInventory()
    if scenario == "presentation" {
        store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
    } else {
        store.setBool(["members", "sharing", "createFiles"], value: false)
    }
    guard var candidate = store.draft else { throw RegressionFailure.assertion("缺少草稿") }
    candidate.setValue(.number(2), at: ["revision"])
    let changes = [ConfigChange(path: scenario == "presentation" ? "/wecom/fileAckTimeoutMs" : "/members/sharing/createFiles",
        before: scenario == "presentation" ? .number(30_000) : .null, after: scenario == "presentation" ? .number(45_000) : .bool(false), risk: "low")]
    await client.enqueueForTest(command: "preview", value: try json(ConfigPreview(currentRevision: 1, nextRevision: 2,
        currentDigest: baseDigest, candidateDigest: appliedDigest, candidate: candidate, changes: changes,
        changeDigest: changeDigest, configurationWarnings: [], inventoryWarnings: [])))
    await store.previewChanges()
    let result = ConfigApplyResult(currentRevision: 1, nextRevision: 2, currentDigest: baseDigest,
        candidateDigest: appliedDigest, candidate: candidate, changes: changes, changeDigest: changeDigest,
        configurationWarnings: [], inventoryWarnings: [], applied: true, serviceRestarted: true, backupFile: "config-r1.json")
    await client.enqueueForTest(command: "apply", value: try json(result))
    await client.enqueueForTest(command: "snapshot", value: try json(snapshot(candidate,
        digest: scenario == "readback-mismatch" ? baseDigest : appliedDigest, revision: 2)))
    await client.enqueueForTest(command: "history", value: try json([ConfigHistoryEntry]()))
    await client.enqueueForTest(command: "inventory", value: try json(emptyInventory(revision: 2,
        digest: scenario == "scan-mismatch" ? baseDigest : appliedDigest)))
    await client.hold("inventory", fail: scenario == "scan-failure")
    await store.applyChanges()
    return (store, client)
}

@MainActor
private func testApplyBackgroundRefresh(_ scenario: String) async throws {
    let (store, client) = try await preparedApplyWithCatalog(scenario)
    if scenario == "readback-mismatch" {
        try require(store.hasChanges && store.errorMessage != nil, "配置回读不一致时不得清理草稿或报成功")
        try require(store.preview == nil && !store.canApply && !store.inventoryIsCurrent,
                    "应用回读不一致时不得沿用旧预览或旧目录")
        try require(!store.inventoryRefreshing, "配置回读失败不得启动后台刷新")
        return
    }
    try require(!store.isBusy && !store.hasChanges && store.revision == 2, "应用应在回读成功后完成，不等待目录刷新")
    try require(store.lastApplyResult?.applied == true && store.errorMessage == nil, "应立即保留成功回执")
    if scenario == "presentation" {
        try require(store.inventoryIsCurrent && !store.inventoryRefreshing, "纯展示修改应复用现有目录")
        let requests = await client.requests(for: "inventory")
        try require(requests.count == 1, "纯展示修改不应再次扫描")
        return
    }
    try require(store.inventoryRefreshing && !store.inventoryIsCurrent, "后台刷新期间旧目录不能用于新增授权")
    for _ in 0..<100 {
        if await client.requests(for: "inventory").count >= 2 { break }
        try await Task.sleep(nanoseconds: 10_000_000)
    }
    let scanRequests = await client.requests(for: "inventory")
    try require(scanRequests.count == 2, "后台扫描应已开始")
    var newerScan: Task<Void, Never>?
    if scenario == "manual-rescan" {
        await client.enqueueForTest(command: "inventory", value: try json(emptyInventory(revision: 2,
            digest: String(repeating: "f", count: 64), capturedAt: "2026-09-12T00:00:10.000Z")))
        newerScan = Task { await store.refreshInventory() }
        for _ in 0..<100 {
            if await client.requests(for: "inventory").count >= 3 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let requests = await client.requests(for: "inventory")
        try require(requests.count == 3, "新手动扫描应替代后台扫描")
    } else if scenario == "new-draft" {
        store.setSkillRoot("/new/draft")
    } else if scenario == "external-sync" {
        await client.enqueueForTest(command: "snapshot", value: try json(snapshot(config(revision: 3), digest: String(repeating: "c", count: 64), revision: 3)))
        await client.enqueueForTest(command: "history", value: try json([ConfigHistoryEntry]()))
        await store.refresh()
    }
    await client.release("inventory")
    await newerScan?.value
    for _ in 0..<100 {
        if !store.inventoryRefreshing { break }
        try await Task.sleep(nanoseconds: 10_000_000)
    }
    // Also allow the deliberately cancellation-ignoring mock to return.
    try await Task.sleep(nanoseconds: 20_000_000)
    try require(!store.inventoryRefreshing, "后台刷新必须退出独立加载状态")
    try require(store.errorMessage == nil && store.lastApplyResult?.applied == true, "目录刷新不得把应用成功变成失败")
    switch scenario {
    case "success":
        try require(store.inventoryIsCurrent && store.inventory?.sourceRevision == 2, "成功刷新应采用对应修订的目录")
    case "scan-failure", "scan-mismatch":
        try require(store.inventoryRefreshWarning != nil && !store.hasChanges && !store.inventoryIsCurrent, "刷新错误仅提示目录警告，不能制造脏草稿")
    case "new-draft":
        try require(store.hasChanges && store.stringValue(["members", "sharing", "skillRoot"]) == "/new/draft" && store.inventory == nil, "过期扫描不能覆盖新草稿")
    case "external-sync":
        try require(store.revision == 3 && store.inventory == nil, "旧扫描不能覆盖更新后的正式修订")
    case "manual-rescan":
        try require(store.inventory?.capturedAt == "2026-09-12T00:00:10.000Z" && store.inventoryIsCurrent, "旧后台结果不能覆盖新手动扫描")
    default: break
    }
}

private func testClientTimeoutAndCancellation() async throws {
    guard let nodePath = ProcessInfo.processInfo.environment["BRIDGE_TEST_NODE"] else {
        throw RegressionFailure.assertion("缺少 BRIDGE_TEST_NODE")
    }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-control-client-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let helper = directory.appendingPathComponent("slow-helper.mjs")
    let script = """
    for await (const _chunk of process.stdin) {}
    setTimeout(() => process.stdout.write(JSON.stringify({ok:true,data:{}}) + "\\n"), 10000);
    """
    try script.write(to: helper, atomically: true, encoding: .utf8)

    let timed = ControlClient(nodePath: nodePath, helperPath: helper.path, configPath: "/tmp/test-config.json", timeoutOverride: 1)
    do {
        _ = try await timed.call(.request("snapshot"))
        throw RegressionFailure.assertion("超时调用不应成功")
    } catch ControlClientError.timedOut(let seconds) {
        try require(seconds == 1, "超时错误应保留配置秒数")
    }

    let cancellable = ControlClient(nodePath: nodePath, helperPath: helper.path, configPath: "/tmp/test-config.json", timeoutOverride: 10)
    let task = Task { try await cancellable.call(.request("snapshot")) }
    try await Task.sleep(nanoseconds: 150_000_000)
    cancellable.cancelActiveCalls()
    do {
        _ = try await task.value
        throw RegressionFailure.assertion("取消后的调用不应成功")
    } catch ControlClientError.cancelled {
        // Expected.
    }

    let logger = AppDiagnosticLogger(stateDir: directory.path)
    let reader = ControlClient(nodePath: nodePath, helperPath: helper.path, configPath: "/tmp/test-config.json", diagnostics: logger)
    let page = Task { try await reader.call(.request("runtimeCheckCli")) }
    try await Task.sleep(for: .milliseconds(150))
    page.cancel()
    do {
        _ = try await page.value
        throw RegressionFailure.assertion("离开页面应取消控制助手的读取")
    } catch where ControlClientError.isCancellation(error) {}
    logger.flush()
    let files = try FileManager.default.contentsOfDirectory(at: directory.appendingPathComponent("logs/control-app"), includingPropertiesForKeys: nil)
    let log = try files.map { try String(contentsOf: $0, encoding: .utf8) }.joined()
    try require(log.contains("control.helper.cancelled") && !log.contains("control.helper.failed"), "页面取消不能记为控制助手故障")
}

private func testAppDiagnosticLoggerRedactsSensitiveValues() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("bridge-app-diagnostics-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let logger = AppDiagnosticLogger(stateDir: directory.path, build: "test-build", maxFileMiB: 1)
    logger.record(
        "app.test.failed",
        level: .error,
        operationId: "069ac65e-679f-4d5f-8f34-635520143773",
        outcome: "failed",
        attributes: [
            "prompt": "private prompt",
            "error": "Bearer app-secret-that-must-not-leak https://example.test/private/path?token=hidden /Users/example/private/config.json",
        ]
    )
    logger.flush()
    let logDirectory = directory.appendingPathComponent("logs/control-app", isDirectory: true)
    let files = try FileManager.default.contentsOfDirectory(at: logDirectory, includingPropertiesForKeys: nil)
    try require(files.count == 1, "App 诊断应生成单个结构化日志文件")
    let data = try Data(contentsOf: files[0])
    let content = String(data: data, encoding: .utf8) ?? ""
    let event = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    try require(event?["schema"] as? String == "local-diagnostics/v1", "App 诊断应使用统一协议")
    try require(content.contains("069ac65e-679f-4d5f-8f34-635520143773"), "operationId 应保留以便关联")
    try require(!content.contains("private prompt"), "提示词不得写入 App 日志")
    try require(!content.contains("app-secret-that-must-not-leak"), "凭据不得写入 App 日志")
    try require(!content.contains("/private/path"), "URL 路径不得写入 App 日志")
    try require(!content.contains("/Users/example"), "本地绝对路径不得写入 App 日志")
    let permissions = try FileManager.default.attributesOfItem(atPath: files[0].path)[.posixPermissions] as? NSNumber
    try require(permissions?.intValue == 0o600, "App 诊断日志必须为 0600")
}

@MainActor
private func testServiceActionsPreserveRuntimeCapabilityAndDraft() async throws {
    for capability in [1, 0] {
        let digest = String(repeating: "a", count: 64)
        var initial = snapshot(config(revision: 1), digest: digest, revision: 1)
        if capability == 1 {
            initial.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1)
            initial.maintenanceSnapshot = RuntimeMaintenanceSnapshot(idle: false, blockers: ["UNSETTLED_OUTBOX"])
        }
        let client = ScriptedClient(responses: [
            "snapshot": [try json(initial)], "history": [.array([])],
            "service": try (0..<6).map { _ in try json(service(revision: 1)) },
        ])
        let store = BridgeStore(client: client)
        await store.refresh()
        store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
        let draft = store.draft
        for action in ["status", "start", "stop", "restart", "disable-login-autostart", "enable-login-autostart"] {
            if action == "disable-login-autostart" { await store.setLoginAutoStart(false) }
            else if action == "enable-login-autostart" { await store.setLoginAutoStart(true) }
            else { await store.serviceAction(action) }
            try require(store.errorMessage == nil, "服务操作应成功：\(action)")
            try require(store.runtimeManagementAvailable == (capability == 1), "服务操作不能丢失或凭空增加版本管理能力：\(action)")
            try require(store.snapshot?.maintenanceSnapshot?.blockers == initial.maintenanceSnapshot?.blockers, "服务操作不能丢失维护阻断信息：\(action)")
            try require(store.snapshot?.maintenanceSnapshot?.idle == initial.maintenanceSnapshot?.idle, "服务操作不能改变维护快照：\(action)")
            try require(store.snapshot?.digest == digest && store.revision == 1, "服务操作不能改变配置基线")
            try require(store.draft == draft && store.hasChanges, "服务操作不能丢失未应用草稿")
        }
        let snapshots = await client.requests(for: "snapshot")
        try require(snapshots.count == 1, "服务回执应局部更新，不另读配置覆盖草稿")
    }
}

@MainActor
private func testRuntimeOlderHelperHasNoWriteEntry() async throws {
    let configuration = config(revision: 1)
    let old = snapshot(configuration, digest: "old-runtime", revision: 1)
    let client = ScriptedClient(responses: ["snapshot": [try json(old)], "history": [.array([])]])
    let store = BridgeStore(client: client)
    await store.refresh()
    try require(!store.runtimeManagementAvailable, "旧助手不能因新 UI 存在而获得版本写权限")
    await store.checkCliUpdate()
    await store.installCliUpdate(restore: true, confirmedDigest: "unknown")
    let requests = await client.requests(for: "runtimeRestoreCli")
    try require(requests.isEmpty, "缺少运行回执时不能提交切换")
}

private func cliCheckFields() -> [String: JSONValue] {
    ["currentVersion": .string("0.177.4"), "latestVersion": .string("0.177.4")]
}

@MainActor
private func testPageReadCancellationPreservesDraft() async throws {
    var current = snapshot(config(revision: 39), digest: "page-base", revision: 39)
    current.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1, cliUpdates: true)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(current)], "history": [.array([])],
        "runtimeCheckCli": [.null, .object(cliCheckFields())],
        "diagnosticsStatus": [.null],
        "inputBatchDiagnostics": [try json(inputBatchDiagnosticsSnapshot()), try json(inputBatchDiagnosticsSnapshot())],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.setString(["codex", "model"], value: "draft-model")
    let draft = store.draft
    for command in ["runtimeCheckCli", "diagnosticsStatus", "inputBatchDiagnostics"] {
        await client.hold(command)
        if command == "runtimeCheckCli" { await client.failNext(command, with: CancellationError()) }
        if command == "diagnosticsStatus" { await client.failNext(command, with: ControlClientError.cancelled) }
        // The third request returns a valid result even after its view disappears.
        let task = Task {
            switch command {
            case "runtimeCheckCli": await store.checkCliUpdate()
            case "diagnosticsStatus": await store.refreshDiagnostics()
            default: await store.refreshInputBatchDiagnostics()
            }
        }
        for _ in 0..<200 {
            if !(await client.requests(for: command)).isEmpty { break }
            try await Task.sleep(for: .milliseconds(1))
        }
        let started = await client.requests(for: command)
        try require(started.count == 1 && store.isBusy, "应在页面读取过程中模拟切页")
        task.cancel()
        await client.release(command)
        await task.value
        try require(store.errorMessage == nil && store.notice == nil && !store.isBusy, "\(command) 切页取消应静默结束并释放忙状态")
        try require(store.hasChanges && store.draft == draft && store.revision == 39, "切页不能改动模型草稿或正式修订")
    }
    try require(store.inputBatchDiagnostics == nil && store.inputBatchDiagnosticsError == nil, "切页后不应写回过期结果或阻止下次加载")
    await store.checkCliUpdate()
    await store.refreshInputBatchDiagnostics()
    try require(store.cliUpdatePreview != nil && store.inputBatchDiagnostics != nil, "重新打开页面应可以正常读取")
}

@MainActor
private func testRapidPageTransition() async throws {
    var current = snapshot(config(revision: 39), digest: "transition", revision: 39)
    current.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1, cliUpdates: true)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(current)], "history": [.array([])],
        "runtimeCheckCli": [.object(cliCheckFields())],
        "inputBatchDiagnostics": [try json(inputBatchDiagnosticsSnapshot())],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    await client.hold("runtimeCheckCli")
    let previous = Task { await store.checkCliUpdate() }
    for _ in 0..<200 {
        if !(await client.requests(for: "runtimeCheckCli")).isEmpty { break }
        try await Task.sleep(for: .milliseconds(1))
    }
    try require(store.isBusy, "上一页必须仍在读取")
    previous.cancel()
    // Start the new page before the old helper can finish on the main actor.
    Task { @MainActor in await client.release("runtimeCheckCli") }
    await store.refreshInputBatchDiagnostics()
    await previous.value
    try require(store.cliUpdatePreview == nil && store.inputBatchDiagnostics != nil, "连续切页应丢弃旧结果并加载新页面")
    try require(!store.isBusy && store.errorMessage == nil, "旧页面退出不能影响新页面")

}

@MainActor
private func testPageReadFailuresRemainVisible() async throws {
    let client = ScriptedClient(responses: ["inputBatchDiagnostics": [.null, .null], "diagnosticsStatus": [.null]])
    let store = BridgeStore(client: client)
    await client.failNext("inputBatchDiagnostics", with: ControlClientError.cancelled)
    await store.refreshInputBatchDiagnostics()
    try require(store.errorMessage == nil && store.notice?.message.contains("已取消") == true, "手动取消应保留提示")
    try require(store.inputBatchDiagnosticsError == nil, "取消不应留下诊断失败状态")
    await client.failNext("inputBatchDiagnostics", with: ControlClientError.timedOut(60))
    await store.refreshInputBatchDiagnostics()
    try require(store.errorMessage?.contains("60 秒") == true && store.inputBatchDiagnosticsError == store.errorMessage, "超时仍应报告")
    await client.failNext("diagnosticsStatus", message: "读取失败")
    await store.refreshDiagnostics()
    try require(store.errorMessage == "读取失败" && !store.isBusy, "真实读取失败仍应弹窗并结束忙状态")
}

@MainActor
private func testCliUpdateChecksConfirmationAndRefreshesVersion() async throws {
    let configuration = config(revision: 8)
    let digest = String(repeating: "a", count: 64)
    var current = snapshot(configuration, digest: digest, revision: 8)
    current.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1, cliUpdates: true)
    let confirmation = String(repeating: "b", count: 64)
    let preview = CliUpdatePreview(currentVersion: "0.173.0", latestVersion: "0.177.3", downloadBytes: 170640825,
                                   updateDigest: confirmation, previousVersion: nil, rollbackDigest: nil, reason: nil)
    let id = UUID().uuidString.lowercased()
    func operation(_ state: String) -> CodexRuntimeOperation {
        CodexRuntimeOperation(operationId: id, kind: "CLI_UPDATE", state: state, phase: state, reason: nil)
    }
    var refreshed = try json(service(revision: 8))
    let cli = RuntimeCodexIdentity(actualCliVersion: "0.177.3", previousVersion: "0.173.0", rollbackDigest: digest)
    refreshed.setValue(try json(cli), at: ["runtime", "codexRuntime"])
    let client = ScriptedClient(responses: [
        "snapshot": [try json(current)], "history": [.array([])], "runtimeCheckCli": [try json(preview)],
        "runtimeUpdateCli": [try json(operation("QUEUED"))], "runtimeOperationStatus": [try json(operation("SUCCEEDED"))],
        "service": [refreshed],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    await store.checkCliUpdate()
    try require(store.cliUpdatePreview?.latestVersion == "0.177.3", "检查需显示目标版本")
    await store.installCliUpdate(restore: false, confirmedDigest: "stale")
    await store.installCliUpdate(restore: true, confirmedDigest: confirmation)
    let unexpected = await client.requests(for: "runtimeUpdateCli") + client.requests(for: "runtimeRestoreCli")
    try require(unexpected.isEmpty, "检查和过期确认均不能开始切换")
    await store.installCliUpdate(restore: false, confirmedDigest: confirmation)
    await store.installCliUpdate(restore: false, confirmedDigest: confirmation)
    let requests = await client.requests(for: "runtimeUpdateCli")
    try require(requests.count == 1 && requests[0].value(at: ["confirmedPreviewDigest"])?.stringValue == confirmation,
                "同一确认只允许启动一次后台更新")
    try require(requests[0].value(at: ["expectedDigest"])?.stringValue == digest && store.runtimeWorkerBusy, "更新绑定配置并显示进度")
    for _ in 0..<100 {
        if store.snapshot?.service.runtime.codexRuntime?.actualCliVersion == cli.actualCliVersion { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    try require(!store.runtimeWorkerBusy && store.cliUpdatePreview == nil, "成功后清理旧确认")
    try require(store.snapshot?.service.runtime.codexRuntime?.actualCliVersion == cli.actualCliVersion, "切换后必须读回 CLI 以刷新模型目录")
    try require(store.revision == 8 && store.draft == configuration, "独立更新不改配置和默认模型")
    let serviceCalls = await client.requests(for: "service")
    try require(serviceCalls.count == 1 && serviceCalls[0].value(at: ["action"])?.stringValue == "status", "更新时不重启服务")
}

@MainActor
private func testCliOfflineRestoreAndLegacyHelper() async throws {
    let digest = String(repeating: "b", count: 64)
    var current = snapshot(config(revision: 2), digest: digest, revision: 2)
    current.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1)
    var upgraded = current
    upgraded.runtimeManagement?.cliUpdates = true
    for reason in ["CLI_WARMUP", "CLI_BUSY"] {
        let blocked = CodexRuntimeOperation(operationId: UUID().uuidString, kind: "CLI_UPDATE",
            state: "FAILED", phase: "CLI_SWITCHING", reason: reason)
        try require(!blocked.cliMessage.contains("回复") && blocked.cliMessage.contains("保留原版本"),
                    "未确认有对话时不能声称机器人正在回复")
        if reason == "CLI_WARMUP" { try require(blocked.cliMessage.contains("后台检查"), "预热超时需说明真实原因") }
        let cliClient = ScriptedClient(responses: [
            "snapshot": [try json(upgraded), try json(upgraded)], "history": [.array([]), .array([])],
            "runtimeCheckCli": [try json(CliUpdatePreview(currentVersion: "0.177.4", latestVersion: "0.178.0",
                downloadBytes: 1, updateDigest: digest, previousVersion: nil, rollbackDigest: nil, reason: nil))],
            "runtimeUpdateCli": [try json(blocked)],
        ])
        let cliStore = BridgeStore(client: cliClient)
        await cliStore.refresh()
        await cliStore.checkCliUpdate()
        await cliStore.installCliUpdate(restore: false, confirmedDigest: digest)
        try require(cliStore.codexRuntimeOperation?.reason == reason, "显示本次切换结果")
        await cliStore.refresh()
        try require(cliStore.codexRuntimeOperation == nil, "同步后不再展示旧的忙碌提示")
    }
    for (phase, label) in [("CLI_RESUME", "续接"), ("CLI_SHARING", "共享")] {
        for blocked in [false, true] {
            let check = CodexRuntimeOperation(operationId: UUID().uuidString, kind: "CLI_UPDATE",
                state: blocked ? "FAILED" : "RUNNING", phase: phase, reason: blocked ? phase : nil)
            try require(check.cliMessage.contains(label) && (!blocked || check.cliMessage.contains("保留原版本")),
                        "升级进度和失败原因要标明具体核对步骤")
        }
    }
    let preview = CliUpdatePreview(currentVersion: "0.177.3", latestVersion: nil, downloadBytes: nil,
                                   updateDigest: nil, previousVersion: "0.173.0", rollbackDigest: digest, reason: "CLI_NETWORK")
    let op = CodexRuntimeOperation(operationId: UUID().uuidString.lowercased(), kind: "CLI_ROLLBACK",
                                   state: "FAILED", phase: "CLI_CATALOG", reason: "CLI_MODEL")
    let client = ScriptedClient(responses: [
        "snapshot": [try json(current), try json(upgraded)], "history": [.array([]), .array([])],
        "runtimeCheckCli": [try json(preview)], "runtimeRestoreCli": [try json(op)],
    ])
    let store = BridgeStore(client: client)
    await store.refresh()
    await store.checkCliUpdate()
    let initial = await client.requests(for: "runtimeCheckCli")
    try require(!store.cliUpdatesAvailable && initial.isEmpty, "旧控制助手不显示或发起新命令")
    await store.refresh()
    await store.checkCliUpdate()
    try require(store.cliUpdatePreview?.previousVersion == "0.173.0", "离线检查保留恢复入口")
    await store.installCliUpdate(restore: true, confirmedDigest: digest)
    let restores = await client.requests(for: "runtimeRestoreCli")
    try require(restores.count == 1 && store.codexRuntimeOperation?.cliMessage.contains("模型") == true,
                "只恢复已确认版本，阻断时给出模型选择提示")

    var ready = try json(upgraded)
    let cli = RuntimeCodexIdentity(actualCliVersion: "0.177.4", previousVersion: "0.177.3", rollbackDigest: digest)
    ready.setValue(try json(cli), at: ["service", "runtime", "codexRuntime"])
    let offline = ScriptedClient(responses: [
        "snapshot": [ready], "history": [.array([])], "runtimeRestoreCli": [try json(op)],
    ])
    let direct = BridgeStore(client: offline)
    await direct.refresh()
    try require(direct.rollbackVersion == "0.177.3" && direct.rollbackDigest == digest, "本地状态直接显示回退入口")
    await direct.installCliUpdate(restore: true, confirmedDigest: "stale")
    await direct.installCliUpdate(restore: true, confirmedDigest: digest)
    let calls = await offline.requests(for: "runtimeRestoreCli")
    let lookups = await offline.requests(for: "runtimeCheckCli")
    try require(lookups.isEmpty && calls.count == 1, "恢复旧版不发起联网检查，过期确认无效")
}

@MainActor
private func testRunningCliChangeProtectsAgainstDuplicate() async throws {
    var current = snapshot(config(revision: 4), digest: "base", revision: 4)
    let op = CodexRuntimeOperation(operationId: UUID().uuidString.lowercased(), kind: "CLI_UPDATE",
                                   state: "RUNNING", phase: "CLI_PROTOCOL", reason: nil)
    current.runtimeManagement = RuntimeManagementCapability(capabilityVersion: 1, cliUpdates: true, pendingCli: op)
    let client = ScriptedClient(responses: ["snapshot": [try json(current)], "history": [.array([])]])
    let store = BridgeStore(client: client)
    await store.refresh()
    store.setString(["codex", "model"], value: "draft")
    await store.checkCliUpdate()
    let requests = await client.requests(for: "runtimeCheckCli")
    try require(store.runtimeWorkerBusy && store.hasChanges && requests.isEmpty, "后台更新保留草稿，不重复提交")
}

@MainActor
private func testPrivateSummaryPageIsScopedToCurrentRevision() async throws {
    let base = snapshot(config(revision: 7), digest: "summary-base", revision: 7)
    let revised = snapshot(config(revision: 8), digest: "summary-new", revision: 8)
    let fixture = """
    {
      "fetchedAt":"2026-12-12T03:00:00Z","enabled":true,"page":2,"pageSize":1,"totalSessions":2,"totalUsers":2,
      "tasks":{"total":2,"active":0,"queued":1,"failed":0,"succeeded":0,"cancelled":0,"needsAttention":1,"waiting":0},
      "attachments":{"count":1,"bytes":null,"expired":null},"artifacts":{"count":0,"bytes":0,"expired":0},
      "sessions":[{"id":"S-02","ownerRef":"U-02","recent":[],"latestStatus":"NEEDS_RECONCILIATION",
        "tasks":{"total":1,"active":0,"queued":0,"failed":0,"succeeded":0,"cancelled":0,"needsAttention":1,"waiting":0},
        "attachments":{"count":1,"bytes":null},"artifacts":{"count":0,"bytes":0,"expired":0}}]
    }
    """
    let page = try JSONDecoder().decode(JSONValue.self, from: Data(fixture.utf8))
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base), try json(revised)], "history": [.array([]), .array([])],
        "privateChatSummary": [page, page],
        "privateChatOwners": [.object(["U-02": .string("林晓")])],
    ])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.refresh()
    store.setString(["members", "model"], value: "draft-model")
    let draft = store.draft
    let result = try await store.readConsole("privateChatSummary", as: PrivateChatSummary.self, page: 2, pageSize: 1)
    let requests = await client.requests(for: "privateChatSummary")
    try require(requests == [.request("privateChatSummary", fields: [
        "revision": .number(7), "page": .number(2), "pageSize": .number(1),
    ])], "分页读取仅传正式修订和页码，不能传草稿或指定其他用户")
    try require(result.page == 2 && result.pageSize == 1 && result.sessions.count == 1 && result.totalSessions == 2,
                "当前页与全部会话的范围应分开")
    try require(result.sessions.first?.ownerRef == "U-02" && result.sessions.first?.statusLabel == "待核对",
                "私聊列表应保留匿名归属和未决状态")
    try require(result.tasks.averageSeconds == nil && result.attachments.bytes == nil && result.artifacts.bytes == 0,
                "未知用量或耗时不能显示为零")
    func receipt(_ status: String, _ delivery: String) -> String {
        PrivateChatSummary.Reply(id: "T", status: status, revision: 0, receivedMs: nil, expiresMs: nil,
                                 cliVersion: nil, textReceipt: "ACKED", delivery: delivery, files: []).receiptSummary
    }
    try require(receipt("FAILED", "DELIVERED") == "失败提示 企微已确认发送", "失败提示的回执不能显示为答复已交付")
    try require(receipt("SUCCEEDED", "FAILED") == "正文 企微已确认发送 · 文件未全部送达", "文件失败不覆盖正文回执")
    try require(receipt("SUCCEEDED", "UNCERTAIN").contains("整体交付 待核对"), "未确认的交付不能推断成失败")
    let names = try await store.readConsole("privateChatOwners", as: [String: String].self)
    let nameRequests = await client.requests(for: "privateChatOwners")
    try require(nameRequests == [.request("privateChatOwners", fields: ["revision": .number(7)])],
                "名称查询不传入成员标识、会话内容或草稿")
    let row = result.sessions[0]
    try require(row.ownerTitle(names) == "林晓" && row.sessionLabel(names) == "会话 S-02 · 成员 U-02",
                "企微姓名下同时保留会话和成员编号，便于识别同名成员")
    try require(row.ownerTitle([:]) == "成员 U-02" && row.sessionLabel([:]) == "会话 S-02"
                && row.ownerTitle(["U-02": "   "]) == "成员 U-02", "离线或无姓名时保留成员短编号")
    await client.hold("privateChatSummary")
    let oldPage = Task { try await store.readConsole("privateChatSummary", as: PrivateChatSummary.self, page: 2, pageSize: 1) }
    try await client.allowSubsequentCalls(afterHolding: "privateChatSummary")
    await store.refresh()
    await client.release("privateChatSummary")
    do {
        _ = try await oldPage.value
        throw RegressionFailure.assertion("修订变化后应丢弃旧范围汇总")
    } catch ControlClientError.operationFailed { }
    try require(store.draft == draft && store.hasChanges && store.draftConflict && store.revision == 8,
                "同步新版后保留草稿和冲突提示")
}

@MainActor
private func testConfigurationStatusRefreshPreservesQueueDraft() async throws {
    var initial = config(revision: 65)
    initial.setValue(.number(10), at: ["limits", "maxQueuedTasks"])
    let blocked = RuntimeMaintenanceSnapshot(idle: false, blockers: ["tasks", "batches", "deliveries"])
    let base = ControlSnapshot(maintenanceSnapshot: blocked, config: initial, digest: "r65",
                               service: service(revision: 65), contexts: nil, canApply: false)
    var ready = service(revision: 65)
    ready.maintenanceSnapshot = .init(idle: true, blockers: [])
    var sending = ready
    sending.maintenanceSnapshot = .init(idle: false, blockers: ["deliveries"])
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base)], "history": [.array([])],
        "service": [try json(ready), try json(sending), try json(ready), try json(ready), try json(ready)],
    ])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.refresh()
    store.setInt(["limits", "maxQueuedTasks"], value: 11)
    guard let draft = store.draft else { throw RegressionFailure.assertion("缺少排队上限草稿") }
    let change = ConfigChange(path: "/limits/maxQueuedTasks", before: .number(10), after: .number(11), risk: "low")
    let preview = ConfigPreview(currentRevision: 65, nextRevision: 66, currentDigest: "r65", candidateDigest: "r66",
                                candidate: draft, changes: [change], changeDigest: "queue", configurationWarnings: [], inventoryWarnings: [])
    await client.enqueueForTest(command: "preview", value: try json(preview))
    await store.previewChanges()
    try require(!store.canApply && store.snapshot?.configurationBlocker?.contains("交付") == true, "交付待核对需单独提示")
    try await store.refreshReadyStatus()
    try require(store.canApply && store.snapshot?.configurationBlocker == nil, "确认空闲后清除上次的阻断")
    try await store.refreshReadyStatus()
    try require(!store.canApply, "预览后新出现的交付仍须阻断")
    await store.applyChanges()
    let writes = await client.requests(for: "apply")
    try require(writes.isEmpty, "阻断时不得提交已打开的确认框")
    try await store.refreshReadyStatus()
    await client.failNext("service")
    do {
        try await store.refreshReadyStatus()
        throw RegressionFailure.assertion("状态读取失败要保守阻断")
    } catch ControlClientError.operationFailed { }
    try require(!store.canApply && store.snapshot?.configurationBlocker?.contains("无法核对") == true, "读取失败不应误报正在回复")
    try await store.refreshReadyStatus()
    try require(store.canApply && store.preview?.changeDigest == "queue" && store.draft == draft && store.revision == 65,
                "同修订状态恢复时保留未应用的排队修改和已核对预览")
}

@MainActor
private func testDashboardReadKeepsDraftAndMaintenanceBlock() async throws {
    let base = ControlSnapshot(maintenanceSnapshot: .init(idle: false, blockers: ["delivery"]),
                               config: config(revision: 7), digest: "blocked", service: service(revision: 7),
                               contexts: nil, canApply: false)
    let updated = try json(service(revision: 7, loginAutoStartEnabled: false))
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base)], "history": [.array([])],
        "service": [updated, try json(service(revision: 8)), updated],
    ])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.refresh()
    store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
    let draft = store.draft
    try await store.refreshReadyStatus()
    try require(store.snapshot?.service.loginAutoStartEnabled == false, "服务就绪后仍须更新状态")
    try require(store.snapshot?.maintenanceSnapshot?.idle == false && store.snapshot?.canApply == false,
                "任务清空不代表维护已结束，轮询不得放开配置应用")
    for attempt in 1...2 {
        if attempt == 2 { await client.failNext("service") }
        do {
            try await store.refreshReadyStatus()
            throw RegressionFailure.assertion("修订不符或读取失败不能当作更新成功")
        } catch ControlClientError.operationFailed { }
        try require(store.draft == draft && store.hasChanges && store.revision == 7 &&
                    store.snapshot?.service.loginAutoStartEnabled == false && store.snapshot?.canApply == false,
                    "保留最近可信状态和草稿")
    }
    let reads = await client.requests(for: "service")
    let snapshots = await client.requests(for: "snapshot")
    try require(snapshots.count == 1 && reads.count == 3 && reads.allSatisfy { $0.value(at: ["action"]) == .string("status") },
                "概览轮询只读服务状态，不重载配置或发起服务操作")
}

@MainActor
private func testDashboardDiscardsLateStatus(fullSync: Bool) async throws {
    let base = snapshot(config(revision: 7), digest: "unchanged", revision: 7)
    let fresh = service(revision: 7, loginAutoStartEnabled: false)
    let sync = ControlSnapshot(config: base.config, digest: base.digest, service: fresh, contexts: nil, canApply: true)
    let client = ScriptedClient(responses: [
        "snapshot": [try json(base), try json(sync)], "history": [.array([]), .array([])],
        "service": [try json(service(revision: 7, running: false, ready: false, lifecycle: "STOPPED")), try json(fresh)],
    ])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.refresh()
    store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
    let draft = store.draft
    await client.hold("service")
    let slow = Task { try await store.refreshReadyStatus() }
    try await client.allowSubsequentCalls(afterHolding: "service")
    if fullSync { await store.refresh() } else { try await store.refreshReadyStatus() }
    await client.release("service")
    try await slow.value
    try require(store.snapshot?.service.loginAutoStartEnabled == false && store.snapshot?.service.runtime.ready == true,
                "同修订的慢响应不得覆盖后发的\(fullSync ? "完整同步" : "状态刷新")")
    try require(store.hasChanges && store.draft == draft && !store.draftConflict, "并发读取不能丢弃有效草稿")
}

@MainActor
private func testServiceRejectsOtherRevisionWhileEditing() async throws {
    for action in ["status", "autostart", "observe"] {
        let original = service(revision: 7, ready: false, lifecycle: "STARTING")
        let base = ControlSnapshot(config: config(revision: 7), digest: "original", service: original, contexts: nil, canApply: true)
        let newer = snapshot(config(revision: 8), digest: "updated", revision: 8)
        let client = ScriptedClient(responses: [
            "snapshot": [try json(base), try json(newer)], "history": [.array([]), .array([])],
            "service": [try json(service(revision: 8, loginAutoStartEnabled: false))],
        ])
        let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
        await store.refresh()
        store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
        let draft = store.draft
        switch action {
        case "autostart": await store.setLoginAutoStart(false)
        case "observe": await store.observeServiceStatus(maxPolls: 1, interval: .milliseconds(1))
        default: await store.serviceAction(action)
        }
        try require(store.snapshot?.service.runtime.configRevision == 7 && store.snapshot?.canApply == false &&
                    store.revision == 7 && store.hasChanges && store.draft == draft, "不能把新修订的就绪状态拼到旧配置上")
        try require((store.errorMessage ?? store.serviceObservationMessage ?? "").contains("同步"), "修订变化时须提示同步")
        let calls = await client.requests(for: "service")
        try require(calls.count == 1, "修订变化不应重复服务操作")
        await store.refresh()
        try require(store.revision == 8 && store.draftConflict && store.draft == draft, "完整同步后标记冲突并保留草稿")
    }
}

@MainActor
private func testServiceLateReadyPreservesDraftAndDoesNotRepeatStart() async throws {
    for failFirst in [false, true] {
        let initial = snapshot(config(revision: 1), digest: "startup-base", revision: 1)
        let starting = try json(service(revision: 1, ready: false, lifecycle: "STARTING"))
        let ready = try json(service(revision: 1, lifecycle: "READY"))
        let client = ScriptedClient(responses: ["snapshot": [try json(initial)], "history": [.array([])],
            "service": failFirst ? [ready, starting, ready] : [starting, ready]])
        let store = BridgeStore(client: client)
        await store.refresh()
        store.setInt(["wecom", "fileAckTimeoutMs"], value: 45_000)
        let draft = store.draft
        if failFirst { await client.failNext("service", message: "Bridge 进程已启动，但未在 30 秒内就绪") }
        await store.serviceAction("start")
        try require(store.shouldObserveService, "启动提交或旧助手超时后需要继续观察")
        try require(store.errorMessage == nil, "仍在启动不能被当成启动失败")
        await store.observeServiceStatus(maxPolls: 2, interval: .milliseconds(1))
        try require(store.snapshot?.service.runtime.ready == true, "晚到就绪必须更新")
        try require(store.draft == draft && store.hasChanges, "服务轮询不能丢失草稿")
        let requests = await client.requests(for: "service")
        try require(requests.filter { $0.value(at: ["action"])?.stringValue == "start" }.count == 1, "只发送一次启动")
        let snapshots = await client.requests(for: "snapshot")
        try require(snapshots.count == 1, "轮询不能刷新整个配置")
    }
}

@MainActor
private func testCancelledServiceObserverDiscardsLateRead() async throws {
    let initial = snapshot(config(revision: 1), digest: "cancel-base", revision: 1)
    let client = ScriptedClient(responses: ["snapshot": [try json(initial)], "history": [.array([])],
        "service": [try json(service(revision: 1, ready: false, lifecycle: "STARTING")), try json(service(revision: 1))]])
    let store = BridgeStore(client: client); await store.refresh(); await store.serviceAction("start")
    await client.hold("service")
    let task = Task { await store.observeServiceStatus(maxPolls: 2, interval: .milliseconds(1)) }
    for _ in 0..<100 {
        if await client.requests(for: "service").count >= 2 { break }
        try await Task.sleep(for: .milliseconds(1))
    }
    task.cancel(); await client.release("service"); await task.value
    try require(store.snapshot?.service.runtime.ready == false, "取消后晚到响应不得覆盖状态")
}

@MainActor
private func testServicePreflightFailureIsNotHiddenByHealthyOldService() async throws {
    let initial = snapshot(config(revision: 1), digest: "preflight", revision: 1)
    let ready = try json(service(revision: 1))
    let client = ScriptedClient(responses: ["snapshot": [try json(initial)], "history": [.array([])], "service": [ready, ready]])
    let store = BridgeStore(client: client); await store.refresh()
    await client.failNext("service", message: "Codex 协议版本不匹配")
    await store.serviceAction("restart")
    try require(store.errorMessage?.contains("协议版本不匹配") == true, "旧进程健康不能掩盖新启动预检失败")
    try require(store.snapshot?.service.runtime.ready == true, "错误后仍需刷新旧进程的真实状态")
}

private func testServiceStatusOlderHelperCompatibility() throws {
    let encoded = try JSONEncoder().encode(service(revision: 1))
    var object = try JSONSerialization.jsonObject(with: encoded) as! [String: Any]
    for key in ["lifecycle", "startup", "actionOutcome"] { object.removeValue(forKey: key) }
    let old = try JSONDecoder().decode(ServiceStatus.self, from: JSONSerialization.data(withJSONObject: object))
    try require(old.title == "Bridge 服务已就绪" && !old.isStarting, "旧助手字段缺省仍可读取")
}

@MainActor
private func testFirstChat(_ scenario: String) async throws {
    let old = String(repeating: "a", count: 64), new = String(repeating: "b", count: 64)
    let digest = String(repeating: "d", count: 64)
    var original = config(revision: 1)
    original.setValue(.bool(false), at: ["members", "enabled"])
    if scenario == "shared" { original.setValue(.array([.string("/Example")]), at: ["members", "sharing", "readOnlyRoots"]) }
    var enabled = original
    enabled.setValue(.bool(true), at: ["members", "enabled"])
    var candidate = enabled
    candidate.setValue(.number(2), at: ["revision"])
    if scenario == "unexpected" { candidate.setValue(.bool(true), at: ["members", "sharing", "publicSearch"]) }
    func status(_ config: JSONValue, _ revision: Int, _ digest: String, _ enabled: Bool) throws -> JSONValue {
        var value = try json(snapshot(config, digest: digest, revision: revision))
        value.setValue(.bool(scenario != "busy"), at: ["canApply"])
        value.setValue(try json(MemberUsage(enabled: enabled, users: 0, total: 0, active: 0, queued: 0)),
                       at: ["service", "runtime", "members"])
        if scenario == "unready" && revision == 2 { value.setValue(.bool(false), at: ["service", "runtime", "ready"]) }
        return value
    }
    let changes = [ConfigChange(path: "/members/enabled", before: .bool(false), after: .bool(true), risk: "high")]
    let preview = ConfigPreview(currentRevision: 1, nextRevision: 2, currentDigest: old, candidateDigest: new,
        candidate: candidate, changes: changes, changeDigest: digest, configurationWarnings: [], inventoryWarnings: [])
    let result = ConfigApplyResult(currentRevision: 1, nextRevision: 2, currentDigest: old, candidateDigest: new,
        candidate: candidate, changes: changes, changeDigest: digest, configurationWarnings: [], inventoryWarnings: [],
        applied: true, serviceRestarted: true, backupFile: nil)
    let client = ScriptedClient(responses: [
        "snapshot": [try status(original, 1, old, false), try status(candidate, 2, scenario == "mismatch" ? old : new, true)],
        "history": [.array([]), .array([])], "preview": [try json(preview)], "apply": [try json(result)],
    ])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.refresh()
    if scenario == "draft" { store.setBool(["members", "sharing", "publicSearch"], value: true) }
    let before = store.draft
    let proposal = await store.prepareFirstChat()
    let requests = await client.requests(for: "preview")
    try require(store.draft == before && store.preview == nil, "首次开通预览或取消不得改动原草稿")
    if ["shared", "busy", "draft"].contains(scenario) {
        try require(proposal == nil && requests.isEmpty && store.firstChatBlocker != nil, "有共享、在途任务或草稿时不能快捷开通")
        return
    }
    try require(requests.count == 1 && requests.first?.value(at: ["draft"]) == enabled, "只预览一个开关")
    if scenario == "unexpected" {
        try require(proposal == nil && store.errorMessage != nil, "变更清单漏报共享变更也必须拦截")
        return
    }
    guard let proposal else { throw RegressionFailure.assertion("未取得首次开通预览 \(store.errorMessage ?? "")") }
    if scenario == "edited" { store.setBool(["members", "sharing", "publicSearch"], value: true) }
    if scenario != "cancel" { await store.confirmFirstChat(proposal) }
    let writes = await client.requests(for: "apply")
    let scans = await client.requests(for: "inventory")
    try require(scans.isEmpty, "首次开通不能主动扫描本机来源")
    if scenario == "cancel" || scenario == "edited" {
        try require(writes.isEmpty && store.boolValue(["members", "enabled"]) == false, "取消或确认前草稿变化不能写配置")
        try require(store.hasChanges == (scenario == "edited"), "必须保留确认期间的新草稿")
        return
    }
    try require(writes.count == 1 && writes[0].value(at: ["draft"]) == enabled &&
                writes[0].value(at: ["confirmedChangeDigest"]) == .string(digest), "仅应用已确认差异一次")
    if scenario == "mismatch" {
        try require(store.errorMessage != nil && store.hasChanges, "回读与回执不一致必须保留草稿并告警")
    } else if scenario == "unready" {
        try require(store.notice?.tone == .warning, "未确认服务就绪不能提示成功")
    } else {
        try require(store.revision == 2 && !store.hasChanges && store.notice?.message.contains("核对实际回复") == true,
                    "回读通过后应提示去企微试发，不声称用户收到")
    }
}

private func testFirstChatReceipts() throws {
    func hint(_ status: String, _ text: String?, _ delivery: String?) -> String {
        PrivateChatSummary.Reply(id: "T", status: status, revision: 1, receivedMs: nil, expiresMs: nil,
            cliVersion: nil, textReceipt: text, delivery: delivery, files: []).firstChatGuidance
    }
    try require(hint("RUNNING", nil, nil).contains("正在处理"), "已接收后不能要求重新试发")
    try require(hint("WAITING_INPUT", nil, nil).contains("补充信息"), "追问应引导在原会话里继续")
    try require(hint("SUCCEEDED", "UNCERTAIN", "UNCERTAIN").contains("待核对"), "生成答复不能代替企微回执")
    try require(hint("SUCCEEDED", "ACKED", "FAILED").contains("文件未全部送达"), "附件交付失败单独提示")
    try require(hint("FAILED", "ACKED", "DELIVERED").contains("尚未确认完成"), "送达失败提示不是首聊成功")
    try require(hint("SUCCEEDED", "ACKED", "DELIVERED").contains("核对实际回复"), "真实收件由企微用户确认")
}

@MainActor
private func testFileEnvironmentReport() async throws {
    let partial = FileEnvironment(available: ["基础问答"], limited: ["Office 文档预览"], missing: ["LibreOffice"], advice: "可继续安装")
    let full = FileEnvironment(available: ["基础问答", "Office 文档预览"], limited: [], missing: [], advice: "组件检查通过")
    let line = "FILE_REPORT " + (try JSONEncoder().encode(partial)).base64EncodedString()
    try require(FileEnvironment.installationReport(line) == partial, "安装器应完整接受中文组件报告")
    try require(FileEnvironment.installationReport("FILE_REPORT -") == .unknown &&
                FileEnvironment.installationReport("EXISTING 4.2.12 READY PRESENT UPGRADE") == nil, "组件缺失不能干扰安装或升级状态机")
    let client = ScriptedClient(responses: ["fileEnvironment": [try json(partial), try json(full)]])
    let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
    await store.checkFileEnvironment()
    try require(store.fileEnvironment == partial, "控制台应显示缺少的组件")
    await store.checkFileEnvironment()
    let checks = await client.requests(for: "doctor")
    try require(store.fileEnvironment == full && checks.isEmpty && store.errorMessage == nil, "复查必须替换旧结果且不运行完整检查")
}

@main
private struct BridgeStoreRegressionTests {
    static func main() async {
        do {
            for scenario in ["cancel", "success", "busy", "shared", "draft", "unexpected", "edited", "mismatch", "unready"] {
                try await testFirstChat(scenario)
            }
            try testFirstChatReceipts()
            try await testFileEnvironmentReport()
            try await testPrivateSummaryPageIsScopedToCurrentRevision()
            try await testDashboardReadKeepsDraftAndMaintenanceBlock()
            try await testConfigurationStatusRefreshPreservesQueueDraft()
            try await testDashboardDiscardsLateStatus(fullSync: false)
            try await testDashboardDiscardsLateStatus(fullSync: true)
            try await testServiceRejectsOtherRevisionWhileEditing()
            try await testServiceLateReadyPreservesDraftAndDoesNotRepeatStart()
            try await testCancelledServiceObserverDiscardsLateRead()
            try testServiceStatusOlderHelperCompatibility()
            try await testServicePreflightFailureIsNotHiddenByHealthyOldService()
            try await testServiceActionsPreserveRuntimeCapabilityAndDraft()
            try await testRuntimeOlderHelperHasNoWriteEntry()
            try await testPageReadCancellationPreservesDraft()
            try await testRapidPageTransition()
            try await testPageReadFailuresRemainVisible()
            try await testRunningCliChangeProtectsAgainstDuplicate()
            try await testCliUpdateChecksConfirmationAndRefreshesVersion()
            try await testCliOfflineRestoreAndLegacyHelper()
            try testBridgeDateTimeUsesLocalTimeZone()
            try testUsageReadModelsDistinguishMissingAndMeasuredData()
            try await testRefreshPreservesDraftAndSurfacesConflict()
            try await testSharingDraft()
            try await testSharingCatalogAndBulkEdits()
            try await testSharingRecoveryAndVerification()
            try await testFirstToolReview()
            try await testConsoleSettings()
            try testConfigChangePresentationUsesProductLanguageAndSafeFallback()
            try await testMessageDesignerScopedDraftAccountingAndUndo()
            try await testMessageOutputValidatesFileAndFollowUpWait()
            try await testInputBatchValidationAndScopedUndo()
            try await testInputBatchApplyUsesPreviewAndVerifiedReadback()
            try await testInputBatchDiagnosticsRefreshAndFailurePreservesSnapshot()
            try await testLoginAutoStartUsesFixedActionsWithoutChangingRuntime()
            try await testApplyAcceptsFreshCandidateDigestWithVerifiedReadback()
            try await testContradictoryApplyReceiptKeepsDraft()
            for scenario in ["success", "scan-failure", "scan-mismatch", "new-draft", "external-sync", "manual-rescan", "presentation", "readback-mismatch"] {
                try await testApplyBackgroundRefresh(scenario)
            }
            try await testClientTimeoutAndCancellation()
            try testAppDiagnosticLoggerRedactsSensitiveValues()
            print("BridgeStoreRegressionTests passed")
        } catch {
            fputs("BridgeStoreRegressionTests failed: \(error)\n", stderr)
            exit(1)
        }
    }
}

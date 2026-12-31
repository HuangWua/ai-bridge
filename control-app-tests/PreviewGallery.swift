#if BRIDGE_PREVIEW
import AppKit
import SwiftUI

// Read-only synthetic update data. Never start a worker, contact GitHub or load credentials.
private struct UpdateGalleryClient: ControlRequesting {
    let sample: PreviewClient
    func cancelActiveCalls() {}
    func call(_ request: JSONValue) async throws -> JSONValue {
        switch request.value(at: ["command"])?.stringValue {
        case "snapshot":
            var value = try await sample.call(request)
            value.setValue(.object(["capabilityVersion": .number(1), "cliUpdates": .bool(true)]), at: ["runtimeManagement"])
            return value
        case "runtimeCheckCli":
            return .object(["currentVersion": .string("0.177.4"), "latestVersion": .string("0.177.5"), "downloadBytes": .number(170640825),
                            "updateDigest": .string(String(repeating: "a", count: 64)), "previousVersion": .string("0.177.3"),
                            "rollbackDigest": .string(String(repeating: "b", count: 64))])
        default:
            return try await sample.call(request)
        }
    }
}

// Allow first-use preview and cancellation in an offscreen window. No write route.
private struct FirstChatGalleryClient: ControlRequesting {
    let sample: PreviewClient
    let enabled: Bool
    let received: Bool
    func cancelActiveCalls() {}
    func call(_ request: JSONValue) async throws -> JSONValue {
        var value = try await sample.call(request)
        switch request.value(at: ["command"])?.stringValue {
        case "snapshot":
            value.setValue(.bool(true), at: ["canApply"])
            value.setValue(.object(["idle": .bool(true), "blockers": .array([])]), at: ["maintenanceSnapshot"])
            value.setValue(.bool(enabled), at: ["config", "members", "enabled"])
            value.setValue(.bool(enabled), at: ["service", "runtime", "members", "enabled"])
            if received { value.setValue(.number(1), at: ["service", "runtime", "members", "total"]) }
        case "service":
            value.setValue(.bool(enabled), at: ["runtime", "members", "enabled"])
            if received { value.setValue(.number(1), at: ["runtime", "members", "total"]) }
        case "privateChatSummary" where received:
            typealias Info = PrivateChatSummary
            let counts = Info.Counts(total: 1, active: 0, queued: 0, failed: 0, succeeded: 1, cancelled: 0,
                                     needsAttention: 1, waiting: 0, averageSeconds: 5)
            let files = Info.Files(count: 0, bytes: nil, expired: 0, nextExpiryAt: nil)
            let reply = Info.Reply(id: "T", status: "SUCCEEDED", revision: 1, receivedMs: nil, expiresMs: nil,
                                   cliVersion: nil, textReceipt: "UNCERTAIN", delivery: "UNCERTAIN", files: [])
            let row = Info.Row(id: "S", ownerRef: "U", lastActivityAt: nil, latestStatus: "SUCCEEDED", tasks: counts,
                               attachments: files, artifacts: files, recent: [reply])
            let data = Info(fetchedAt: ISO8601DateFormatter().string(from: sample.now), enabled: true, page: 1,
                            pageSize: 4, totalSessions: 1, totalUsers: 1, tasks: counts, attachments: files, artifacts: files, sessions: [row])
            return try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(data))
        case "preview":
            value.setValue(.number(2), at: ["candidate", "revision"])
            value.setValue(.array([]), at: ["inventoryWarnings"])
            value.setValue(.array([.object(["path": .string("/members/enabled"), "before": .bool(false),
                "after": .bool(true), "risk": .string("high")])]), at: ["changes"])
        default: break
        }
        return value
    }
}

// Cache our hosting view, never the desktop.
@main @MainActor
struct PreviewGallery {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        app.appearance = NSAppearance(named: .aqua)
        Task { @MainActor in
            do {
                try await smoke()
                try await controlHitTests()
                try await renderSetup()
                for (page, name) in [(ConsolePage.overview, "overview"), (.engines, "engines"),
                                     (.capabilities, "capabilities"), (.contexts, "contexts"), (.settings, "settings")] {
                    try await render(page, name)
                    try await render(page, "\(name)-compact", width: 840, height: 600)
                }
                try await render(.capabilities, "capabilities-setup", scenario: .empty, width: 840, height: 600)
                try await render(.capabilities, "capabilities-skills", width: 840, height: 600)
                try await render(.capabilities, "capabilities-folders", width: 840, height: 740)
                try await render(.capabilities, "capabilities-dark", width: 840, height: 600)
                try await render(.overview, "empty", scenario: .empty)
                try await render(.overview, "first-chat", scenario: .empty, width: 840, height: 660)
                try await render(.overview, "first-receipt", scenario: .empty, width: 840, height: 660)
                try await render(.settings, "file-environment", width: 840, height: 715)
                try await render(.overview, "offline", scenario: .offline)
                try await render(.overview, "missing", scenario: .missing, width: 1440, height: 1000)
                try await render(.settings, "conversation", width: 1180, height: 800, messageTab: .content)
                try await render(.settings, "conversation-compact", width: 840, height: 680, messageTab: .content)
                try await render(.settings, "conversation-input", width: 1180, height: 810, messageTab: .inputBatch)
                try await render(.settings, "conversation-input-compact", width: 840, height: 680, messageTab: .inputBatch)
                try await render(.settings, "conversation-output", width: 1180, height: 810, messageTab: .output)
                try await render(.settings, "conversation-output-compact", width: 840, height: 680, messageTab: .output)
                try await render(.settings, "messages", width: 1512, height: 900, messageTab: .delivery)
                try await render(.settings, "messages-compact", width: 840, height: 680, messageTab: .delivery)
                print("AI Bridge · 28 console + 3 installer snapshots")
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("Preview failed: \(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }

    enum Failure: Error { case invalidSample, lostDraft, allowedMutation, noImage, missedControl(String) }

    static func smoke() async throws {
        var navigation = SharingNavigation(page: .skills)
        navigation.skills.query = SharingQuery(search: "notes", filter: .dependency, selectedOnly: true)
        navigation.tools.query.source = "original"
        navigation.skills.folded["local"] = true
        navigation.skills.anchor.row = ("skills:local/notes", "local", .top)
        navigation.locate(.tools, source: "library")
        guard navigation.current == .tools, navigation.results.query == SharingQuery(source: "library") else {
            throw Failure.missedControl("dependency lookup")
        }
        navigation.lookup = nil
        guard navigation.current == .skills, navigation.skills.query == SharingQuery(search: "notes", filter: .dependency, selectedOnly: true),
              navigation.tools.query.source == "original", navigation.skills.folded["local"] == true,
              navigation.skills.anchor.row?.id == "skills:local/notes" else { throw Failure.lostDraft }
        for scenario in PreviewScenario.allCases {
            let client = PreviewClient(scenario: scenario)
            let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
            await store.refresh()
            let stats = try await store.readConsole("privateChatSummary", as: PrivateChatSummary.self, page: 2, pageSize: 12)
            guard store.snapshot?.service.runtime.ready == (scenario != .offline),
                  store.snapshot?.service.runtime.messageOutput?.fileAckTimeoutMs == 30_000,
                  store.intValue(["wecom", "fileAckTimeoutMs"]) == 30_000,
                  store.intValue(["wecom", "inlineMaxBytes"]) == 20_480,
                  store.intValue(["wecom", "streamMaxLifetimeMs"]) == 300_000,
                  let preview = ConversationSamples.bundled, preview.passive.count == 7, preview.proactive.count == 7,
                  preview.passive.first?.visible(through: 5).map(\.id) == ["u1", "r1", "u2", "r2"],
                  stats.sessions.map(\.statusLabel) == (scenario == .empty ? [] : Array(repeating: "已生成答复", count: 3)),
                  stats.sessions.compactMap({ $0.recent.first?.delivery }) == (scenario == .empty ? [] : ["UNCERTAIN", "FAILED", "DELIVERED"])
            else { throw Failure.invalidSample }
            await store.refreshInventory()
            let tools = store.sharedItems(.tools)
            guard store.inventoryIsCurrent, tools.isEmpty == (scenario == .empty) else { throw Failure.invalidSample }
            if scenario != .offline {
                let access = try await store.readConsole("memberAccess", as: MemberAccess.self)
                guard access.tools == (scenario == .empty ? [] : ["handbook/search"]),
                      access.unavailable == (scenario == .empty ? [] : ["marmot-ops/marmot_module_list"])
                else { throw Failure.invalidSample }
                if scenario != .empty {
                    let selected = SharingKind.tools.selections(store.draft)
                    let stale = tools.filter { $0.canSelect && $0.selected && selected[$0.key] != $0.pin }
                    guard stale.map(\.key) == access.unavailable else { throw Failure.invalidSample }
                    store.chooseShared(stale, enabled: true, reconfirm: true)
                    guard store.hasChanges, SharingKind.tools.selections(store.draft).count == selected.count
                    else { throw Failure.lostDraft }
                }
            }
            if scenario == .empty { store.setBool(["members", "sharing", "publicSearch"], value: true) }
            else {
                guard let first = tools.first, first.key == "handbook/search" else { throw Failure.invalidSample }
                store.chooseShared([first], enabled: false)
                store.chooseShared(tools.filter { !$0.canSelect }, enabled: true)
                guard SharingKind.tools.selections(store.draft).count == 1 else { throw Failure.invalidSample }
            }
            try await store.refreshReadyStatus()
            await store.previewChanges()
            guard store.hasChanges, store.preview?.changes.contains(where: { $0.path.hasPrefix("/members/sharing/") }) == true,
                  !store.canApply else { throw Failure.lostDraft }
            store.resetDraft()
            guard !store.hasChanges else { throw Failure.lostDraft }
            do {
                _ = try await client.call(.request("service", fields: ["action": .string("restart")]))
                throw Failure.allowedMutation
            } catch ControlClientError.operationFailed(let message) {
                guard message.contains("离线预览"), !message.contains("/") else { throw Failure.invalidSample }
            }
        }
        print("AI Bridge · Preview fixtures verified")
    }

    @MainActor final class HitState: ObservableObject {
        @Published var expanded = false
        @Published var picked = false
        @Published var count = 5
        @Published var length = 72
    }

    struct HitFixture: View {
        @ObservedObject var state: HitState
        var body: some View {
            VStack(spacing: 0) {
                DisclosureGroup("展开测试", isExpanded: $state.expanded) {
                    VStack(spacing: 0) {
                        MessageNumericRow(title: "最多动态条数", value: $state.count, range: 1...8, step: 1, suffix: "条")
                        MessageNumericRow(title: "单条动态长度", value: $state.length, range: 24...120, step: 8, suffix: "字符")
                    }
                }
                .disclosureGroupStyle(ConsoleDisclosureStyle())
                .frame(width: 400, height: 160, alignment: .topLeading)
                let item = SharingItem(kind: .tools, key: "test/read", name: "共享测试", source: "test",
                    pluginId: nil, route: "native", pin: String(repeating: "a", count: 64), requires: [],
                    status: "原生", selected: false, verified: false)
                SharingChoice(row: SharingRow(item: item, pin: state.picked ? item.pin : nil, applied: nil,
                    missing: [], failedCheck: false, visible: false, lastCall: nil), selected: $state.picked,
                    showPlugin: false, groupedFailure: false, confirm: {}, locateDependency: { _ in }).frame(width: 400, height: 40)
            }
        }
    }

    // Dispatch only to our own offscreen fixtures. Never post events to the desktop.
    static func click(in window: NSWindow, x: CGFloat, y: CGFloat) async throws {
        guard let view = window.contentView else { throw Failure.noImage }
        view.layoutSubtreeIfNeeded()
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: view.bounds.height - y),
                                                 modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                 windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                 clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)
            else { throw Failure.missedControl("event") }
            window.sendEvent(event)
        }
        try await Task.sleep(for: .milliseconds(60))
    }

    static func controlHitTests() async throws {
        let state = HitState()
        let view = NSHostingView(rootView: HitFixture(state: state))
        let window = NSWindow(contentRect: NSRect(x: -12000, y: -12000, width: 400, height: 200),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = view
        window.orderBack(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(120))
        func click(_ x: CGFloat, _ y: CGFloat) async throws {
            try await PreviewGallery.click(in: window, x: x, y: y)
        }
        for _ in 0..<2 {
            let previous = state.picked
            try await click(26, 180)
            guard previous != state.picked, !state.expanded else { throw Failure.missedControl("sharing checkbox") }
        }
        for x: CGFloat in [14, 52, 205, 388, 52] {
            let previous = state.expanded
            try await click(x, 22)
            guard previous != state.expanded else { throw Failure.missedControl("disclosure at \(x)") }
        }
        // Hit the edges of both buttons, outside the actual plus/minus glyphs.
        try await click(369, 58)
        try await click(356, 134)
        guard state.expanded, state.count == 6, state.length == 64 else { throw Failure.missedControl("step") }
        try await click(210, 122)
        try await Task.sleep(for: .milliseconds(240))
        guard let popover = window.childWindows?.first, let editor = popover.firstResponder as? NSTextView,
              state.expanded, state.length == 64 else { throw Failure.missedControl("edit") }
        for (input, expected) in [("121", 64), ("79", 79)] {
            editor.selectAll(nil)
            editor.insertText(input, replacementRange: editor.selectedRange())
            try await Task.sleep(for: .milliseconds(60))
            guard let submit = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                                timestamp: ProcessInfo.processInfo.systemUptime,
                                                windowNumber: popover.windowNumber, context: nil, characters: "\r",
                                                charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)
            else { throw Failure.missedControl("return key") }
            popover.sendEvent(submit)
            try await Task.sleep(for: .milliseconds(100))
            guard state.length == expected, state.expanded else { throw Failure.missedControl("entry \(input)") }
        }
        try await click(86, 180)
        try await Task.sleep(for: .milliseconds(180))
        guard !state.picked, let details = window.childWindows?.first,
              let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                  timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: details.windowNumber,
                  context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)
        else { throw Failure.missedControl("read-only sharing details") }
        if !details.performKeyEquivalent(with: escape) { details.sendEvent(escape) }
        try await Task.sleep(for: .milliseconds(260))
        guard !state.picked, window.childWindows?.isEmpty != false else { throw Failure.missedControl("escape sharing details") }
        print("AI Bridge · Separate sharing checkbox and details, disclosure, step buttons and numeric entry verified")
    }

    static func renderSetup() async throws {
        let files = FileEnvironment(available: ["基础问答", "基础 Excel 和文档生成"],
            limited: ["表格汇总", "高级工作簿", "图表绘制", "图片和 PDF 处理", "Office 文档预览"],
            missing: ["Codex Python", "LibreOffice"], advice: "可先使用基础功能。")
        let line = "FILE_REPORT " + (try JSONEncoder().encode(files)).base64EncodedString()
        let stages = ["CHECK", "FILE_CHECK", line]
        for (name, phases, expected) in [
            ("install-files", stages + ["READY"], "READY"),
            ("install-existing", stages + ["EXISTING 4.2.10 READY MISSING UPGRADE"], "EXISTING"),
            ("install-finish", stages + ["READY", "SERVICE", "CONTROL", "DONE"], "DONE")
        ] {
            let view = NSHostingView(rootView: previewInstaller(phases, expected: expected))
            let size = view.fittingSize
            guard size.width == 550, size.height < 710 else { throw Failure.invalidSample }
            let window = NSWindow(contentRect: .init(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.alphaValue = 0
            window.setFrameOrigin(NSPoint(x: -12000, y: -12000))
            window.contentView = view
            window.orderBack(nil)
            defer { window.close() }
            try await Task.sleep(for: .milliseconds(160))
            view.layoutSubtreeIfNeeded()
            guard let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw Failure.noImage }
            view.cacheDisplay(in: view.bounds, to: image)
            guard let png = image.representation(using: .png, properties: [:]) else { throw Failure.noImage }
            try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent(name + ".png"))
            print("\(name) \(image.pixelsWide)×\(image.pixelsHigh)")
        }
    }

    static func render(_ page: ConsolePage, _ name: String, scenario: PreviewScenario = .active,
                       width: CGFloat = 1180, height: CGFloat = 780, messageTab: MessageDesignTab? = nil) async throws {
        let size = NSSize(width: width, height: height)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.setFrameOrigin(NSPoint(x: -12000, y: -12000))
        let sample = PreviewClient(scenario: scenario)
        let client: any ControlRequesting
        if page == .engines { client = UpdateGalleryClient(sample: sample) }
        else if page == .overview && scenario == .empty {
            client = FirstChatGalleryClient(sample: sample, enabled: name != "empty", received: name == "first-receipt")
        }
        else { client = sample }
        let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
        await store.refresh()
        guard store.snapshot != nil else { throw Failure.invalidSample }
        if name == "file-environment" {
            await store.checkFileEnvironment()
            guard store.fileEnvironment?.missing == ["LibreOffice"] else { throw Failure.invalidSample }
        }
        if name == "empty", store.firstChatBlocker != nil { throw Failure.invalidSample }
        if name == "capabilities-folders" { store.setReadOnlyRoots(["/Example/Shared", "/Example/NAS", "/Example/Offline"]) }
        if page == .capabilities && name != "capabilities-setup" { await store.refreshInventory() }
        if name == "capabilities-folders", store.inventory?.rootIssues?.map(\.reason) != ["连接超时", "目录离线"] {
            throw Failure.invalidSample
        }
        store.dismissNotice()
        if name == "engines-compact" {
            store.setString(["members", "model"], value: "offline-demo-model-with-a-very-long-display-name-unlisted-1234567890")
        }
        if page == .engines { await store.checkCliUpdate() }
        // For the minimum production size, omit the preview-only scenario bar.
        let sharingPage: SharingPage = name == "capabilities-skills" ? .skills : name == "capabilities-folders" ? .general : .tools
        let content = width == 840 || messageTab != nil
            ? AnyView(ConsoleRootView(store: store, initialPage: page, initialMessageTab: messageTab, initialSharingPage: sharingPage,
                                      initialSettings: name == "file-environment" ? .checks : .service))
            : AnyView(DemoConsole(scenario: scenario, page: page, preparedStore: store))
        let darkSystem = name == "capabilities-dark"
        if darkSystem { window.appearance = NSAppearance(named: .darkAqua) }
        let view = NSHostingView(rootView: content)
        window.contentView = view
        window.setContentSize(size)
        window.orderBack(nil)
        defer { window.close() }
        view.layoutSubtreeIfNeeded()
        for _ in 0..<4 {
            try await Task.sleep(for: .milliseconds(220))
            window.displayIfNeeded()
        }
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        if width <= 1180, view.bounds.size != size { throw Failure.invalidSample }
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw Failure.noImage }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        guard let data = bitmap.representation(using: .png, properties: [:]) else { throw Failure.noImage }
        let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try data.write(to: output.appendingPathComponent(name + ".png"), options: .atomic)
        print("\(name) \(bitmap.pixelsWide)×\(bitmap.pixelsHigh)")
        if name == "empty" {
            try await click(in: window, x: 1074, y: 352)
            try await Task.sleep(for: .milliseconds(260))
            guard let prompt = window.attachedSheet, !store.hasChanges, store.errorMessage == nil,
                  let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: prompt.windowNumber,
                      context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)
            else { throw Failure.missedControl("first chat confirmation") }
            if !prompt.performKeyEquivalent(with: escape) { prompt.sendEvent(escape) }
            try await Task.sleep(for: .milliseconds(300))
            guard window.attachedSheet == nil, !store.hasChanges, store.errorMessage == nil,
                  !store.boolValue(["members", "enabled"]) else { throw Failure.missedControl("cancel first chat") }
            print("AI Bridge · First chat button and cancel without a draft verified")
        }
        if darkSystem {
            // Sample the empty canvas between the sidebar and content, across backing scales.
            func checkLightAppearance() throws {
                let x = 210 * bitmap.pixelsWide / Int(width)
                guard window.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua,
                      let color = bitmap.colorAt(x: x, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB),
                      color.brightnessComponent > 0.9 else { throw Failure.missedControl("fixed light appearance") }
            }
            try checkLightAppearance()
            for y: CGFloat in [156, 203] {
                try await click(in: window, x: 96, y: y)
                try await Task.sleep(for: .milliseconds(240))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                try checkLightAppearance()
            }
            print("AI Bridge · Light appearance preserved across navigation on a dark system")
        }
        if name == "capabilities-compact" {
            guard let find = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: "f", charactersIgnoringModifiers: "f", isARepeat: false, keyCode: 3),
                  window.performKeyEquivalent(with: find) else { throw Failure.missedControl("sharing find shortcut") }
            try await Task.sleep(for: .milliseconds(180))
            guard let search = window.firstResponder as? NSTextView, !store.hasChanges else { throw Failure.missedControl("sharing search focus") }
            search.insertText("handbook/lookup", replacementRange: search.selectedRange())
            try await Task.sleep(for: .milliseconds(240))
            // The one matching row requires a separate read-only confirmation.
            try await click(in: window, x: 246, y: 264)
            try await Task.sleep(for: .milliseconds(260))
            guard let prompt = window.attachedSheet, !store.hasChanges,
                  let enter = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: prompt.windowNumber,
                      context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)
            else { throw Failure.missedControl("first grant review") }
            prompt.sendEvent(enter)
            try await Task.sleep(for: .milliseconds(330))
            guard window.attachedSheet == nil && !store.hasChanges else { throw Failure.missedControl("return must not grant access") }
            print("AI Bridge · Sharing search, manual review and safe default verified")
        }
        if name == "contexts-compact" {
            func scrollViews(_ root: NSView) -> [NSScrollView] {
                root.subviews.compactMap { $0 as? NSScrollView } + root.subviews.flatMap(scrollViews)
            }
            let candidates = scrollViews(view).filter { ($0.documentView?.frame.height ?? 0) > $0.contentView.bounds.height }
            guard let scroll = candidates.first, let fullHeight = scroll.documentView?.frame.height else { throw Failure.invalidSample }
            let original = scroll.contentView.bounds.origin.y
            // Only use local AppKit responders, never inject input into the desktop.
            window.recalculateKeyViewLoop()
            let first = window.firstResponder
            window.selectNextKeyView(nil)
            print("Window focus advanced: \(window.firstResponder !== first)")
            scroll.contentView.scroll(to: NSPoint(x: 0, y: fullHeight - scroll.contentView.bounds.height))
            scroll.reflectScrolledClipView(scroll.contentView)
            try await Task.sleep(for: .milliseconds(180))
            guard scroll.contentView.bounds.origin.y != original else { throw Failure.invalidSample }
            // Bottom pager on the full page, then the top pager on the short page.
            for next in [true, false] {
                try await click(in: window, x: next ? 750 : 619, y: next ? 546 : 363)
                try await Task.sleep(for: .milliseconds(440))
                view.layoutSubtreeIfNeeded()
                guard let current = scrollViews(view).first(where: { $0.bounds.width == scroll.bounds.width }),
                      let pageHeight = current.documentView?.frame.height,
                      next ? pageHeight < fullHeight : pageHeight == fullHeight,
                      abs(current.contentView.bounds.origin.y - original) < 1
                else { throw Failure.missedControl(next ? "下一页" : "上一页") }
            }
            print("AI Bridge · Native session pagination and scroll position verified")
        }
    }
}
#endif

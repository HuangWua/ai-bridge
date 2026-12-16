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
                for (page, name) in [(ConsolePage.overview, "overview"), (.engines, "engines"),
                                     (.capabilities, "capabilities"), (.contexts, "contexts"), (.settings, "settings")] {
                    try await render(page, name)
                    try await render(page, "\(name)-compact", width: 840, height: 600)
                }
                try await render(.overview, "empty", scenario: .empty)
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
                print("AI Bridge · 5 pages + message settings · 4 states · 21 native snapshots")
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
                SharedChoiceRow(title: "共享测试", selected: $state.picked) {
                    HStack { Text("共享测试"); Spacer(); Text("可选") }
                }.frame(width: 400, height: 40)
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
        for x: CGFloat in [18, 190, 356] {
            let previous = state.picked
            try await click(x, 180)
            guard previous != state.picked, !state.expanded else { throw Failure.missedControl("choice at \(x)") }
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
        print("AI Bridge · Native choice row, disclosure, step buttons and numeric entry verified")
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
        let client: any ControlRequesting = page == .engines ? UpdateGalleryClient(sample: sample) : sample
        let store = BridgeStore(client: client, diagnostics: AppDiagnosticLogger(stateDir: nil))
        await store.refresh()
        guard store.snapshot != nil else { throw Failure.invalidSample }
        if page == .capabilities { await store.refreshInventory() }
        store.dismissNotice()
        if name == "engines-compact" {
            store.setString(["members", "model"], value: "offline-demo-model-with-a-very-long-display-name-unlisted-1234567890")
        }
        if page == .engines { await store.checkCliUpdate() }
        // For the minimum production size, omit the preview-only scenario bar.
        let content = width == 840 || messageTab != nil
            ? AnyView(ConsoleRootView(store: store, initialPage: page, initialMessageTab: messageTab))
            : AnyView(DemoConsole(scenario: scenario, page: page, preparedStore: store))
        let view = NSHostingView(rootView: content.preferredColorScheme(.light))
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

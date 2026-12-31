import AppKit
import SwiftUI

enum ConsolePage: String, CaseIterable, Identifiable {
    case overview = "运行概览"
    case engines = "Codex 与模型"
    case capabilities = "共享范围"
    case contexts = "会话与存储"
    case settings = "系统设置"

    var id: String { rawValue }
    var icon: String {
        switch self {
        case .overview: return "square.grid.2x2"
        case .engines: return "cpu"
        case .capabilities: return "square.stack.3d.up"
        case .contexts: return "bubble.left.and.bubble.right"
        case .settings: return "gearshape"
        }
    }
}

enum SettingsPane: String, CaseIterable {
    case service = "企微与服务"
    case messages = "对话与交付"
    case changes = "变更与回滚"
    case diagnostics = "诊断"
    case checks = "上线检查"
    case about = "关于"
}

struct ConsoleRootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var store: BridgeStore
    @State private var page: ConsolePage
    @State private var settings: SettingsPane = .service
    @State private var messageTab: MessageDesignTab = .content
    @State private var sharing: SharingNavigation

    init(store: @autoclosure @escaping () -> BridgeStore, initialPage: ConsolePage = .overview,
         initialMessageTab: MessageDesignTab? = nil, initialSharingPage: SharingPage = .tools, initialSettings: SettingsPane = .service) {
        _store = StateObject(wrappedValue: store())
        _page = State(initialValue: initialPage)
        _sharing = State(initialValue: SharingNavigation(page: initialSharingPage))
        _settings = State(initialValue: initialMessageTab == nil ? initialSettings : .messages)
        if let initialMessageTab { _messageTab = State(initialValue: initialMessageTab) }
    }

    private func navigateSettings(_ selection: SettingsPane) {
        settings = selection
        page = .settings
    }

    private func openModels() {
        page = .engines
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 46, height: 46)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("AI Bridge").font(.system(size: 19, weight: .bold)).foregroundStyle(AppPalette.navy)
                    Text("企微助手  ·  " + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "开发版"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(16)
            VStack(spacing: 6) {
                ForEach(ConsolePage.allCases) { item in
                    let selected = item == page
                    Button {
                        page = item
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: item.icon).frame(width: 20)
                            Text(item.rawValue)
                        }
                        .font(.system(size: 14, weight: selected ? .semibold : .medium))
                        .padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 41, alignment: .leading)
                        .foregroundStyle(selected ? AppPalette.blue : AppPalette.navy)
                        .background(selected ? AppPalette.blueSoft : Color.clear, in: RoundedRectangle(cornerRadius: 10))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 12).padding(.top, 10)
            Spacer()
            if store.hasChanges && page != .capabilities {
                Button {
                    navigateSettings(.changes)
                } label: {
                    Label(store.draftConflict ? "草稿冲突" : "查看草稿 · \(store.draftChangeCount) 项",
                          systemImage: "pencil.and.list.clipboard")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).tint(store.draftConflict ? AppPalette.red : AppPalette.blue)
                .controlSize(.large).padding(14)
            }
            Divider()
            HStack {
                VStack(alignment: .leading, spacing: 6) {
                    Label(store.snapshot?.service.runtime.ready == true ? "服务已就绪" : "服务未就绪",
                          systemImage: "circle.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(store.snapshot?.service.runtime.ready == true ? AppPalette.teal : AppPalette.slate)
                    Text("配置修订 r\(store.revision)").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button { Task { await store.refresh() } } label: {
                    Label("同步", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
                }
                .disabled(store.isBusy).help("同步服务与已应用配置，保留草稿")
            }
            .padding(16)
        }
        .frame(width: 200).background(AppPalette.surface)
    }

    private var configurationStatusPane: SettingsPane? {
        guard scenePhase == .active, !store.isBusy, settings == .changes || settings == .messages else { return nil }
        return settings
    }

    private var systemSettings: some View {
        VStack(spacing: 0) {
            Picker("系统设置", selection: $settings) {
                ForEach(SettingsPane.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }.pickerStyle(.segmented).labelsHidden().padding(.horizontal, 22).padding(.top, 16)
            switch settings {
            case .service:
                ServiceSettingsView(store: store, openModels: openModels, openAccess: { page = .capabilities }, openDelivery: {
                    messageTab = .delivery
                    navigateSettings(.messages)
                })
            case .messages:
                MessageDesignView(store: store, onOpenExecutionLimits: openModels, selectedTab: $messageTab)
            case .changes: ChangesView(store: store)
            case .diagnostics: DiagnosticCenterView(store: store)
            case .checks: ReleaseChecksView(store: store)
            case .about: BridgeAboutView()
            }
        }
        .task(id: configurationStatusPane) {
            guard configurationStatusPane != nil else { return }
            while !Task.isCancelled {
                try? await store.refreshReadyStatus()
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Divider()
            ZStack {
                AppPalette.canvas.ignoresSafeArea()
                Group {
                    switch page {
                    case .overview:
                        BridgeDashboard(store: store, openSessions: { page = .contexts },
                                        openModels: openModels, openAccess: { page = .capabilities },
                                        openService: { navigateSettings(.service) }, openChanges: { navigateSettings(.changes) })
                    case .engines: EnginePreferencesView(store: store)
                    case .capabilities: SharingView(store: store, navigation: $sharing) { navigateSettings(.changes) }
                    case .contexts: SessionContextsView(store: store)
                    case .settings: systemSettings
                    }
                }
                if store.isBusy {
                    Color.black.opacity(0.08).ignoresSafeArea()
                    VStack(spacing: 12) {
                        ProgressView(store.activeOperation?.title ?? "正在处理…")
                        if store.activeOperation?.cancellable == true {
                            Button("取消只读操作") { store.cancelCurrentOperation() }
                                .buttonStyle(.bordered)
                        } else {
                            Text("配置写入操作完成前不可中断")
                                .font(.caption2)
                                .foregroundStyle(AppPalette.slate)
                        }
                    }
                    .padding(.horizontal, 22)
                    .padding(.vertical, 16)
                    .background(.regularMaterial)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
            }
            .safeAreaInset(edge: .bottom) {
                if let notice = store.notice {
                    HStack(spacing: 10) {
                        Image(systemName: noticeIcon(notice.tone)).foregroundStyle(noticeColor(notice.tone))
                        Text(notice.message).font(.caption).foregroundStyle(AppPalette.navy).lineLimit(4).textSelection(.enabled)
                        Spacer()
                        CompactActionButton("关闭") { store.dismissNotice() }
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .background(.regularMaterial)
                    .overlay(alignment: .top) { Divider() }
                }
            }
        }
        .frame(minWidth: 840, minHeight: 600)
        .preferredColorScheme(.light)
        .disclosureGroupStyle(ConsoleDisclosureStyle())
        .task {
            if store.snapshot == nil { await store.refresh() }
        }
        .task(id: store.shouldObserveService) {
            if store.shouldObserveService { await store.observeServiceStatus() }
        }
        .task(id: page) {
            store.recordNavigation(page.rawValue)
        }
        .alert("操作未完成", isPresented: Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )) {
            Button("知道了") { store.errorMessage = nil }
        } message: {
            Text(store.errorMessage ?? "未知错误")
        }
    }

    private func noticeIcon(_ tone: StoreNoticeTone) -> String {
        switch tone {
        case .success: return "checkmark.circle.fill"
        case .info: return "info.circle.fill"
        case .warning: return "exclamationmark.triangle.fill"
        }
    }

    private func noticeColor(_ tone: StoreNoticeTone) -> Color {
        switch tone {
        case .success: return AppPalette.teal
        case .info: return AppPalette.blue
        case .warning: return AppPalette.amber
        }
    }
}

private struct ServiceButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    let primary: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.callout.weight(.semibold))
            .foregroundStyle(primary ? AppPalette.navy : .white)
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(.white.opacity(primary ? 1 : 0.14), in: Capsule())
            .contentShape(Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.76 : 1) : 0.56)
    }
}

private struct ServiceSettingsView: View {
    @ObservedObject var store: BridgeStore
    let openModels: () -> Void
    let openAccess: () -> Void
    let openDelivery: () -> Void
    @State private var pendingServiceAction: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                PageHeader(title: "企微与服务", subtitle: "管理私聊入口、服务自启、消息投递和输入合并")
                if let status = store.snapshot?.service {
                    statusHero(status)
                    loginAutoStartControl(status)
                    memberSettings(status.runtime)
                    inputBatchOverview(status.runtime.inputBatches)
                    settings(status.runtime)
                } else {
                    InlineNotice(icon: "info.circle", text: "正在读取本地 Bridge 状态。", tone: .neutral)
                }
            }
            .consolePagePadding()
        }
        .confirmationDialog(serviceConfirmationTitle, isPresented: Binding(
            get: { pendingServiceAction != nil },
            set: { if !$0 { pendingServiceAction = nil } }
        )) {
            if let action = pendingServiceAction {
                Button(action == "stop" ? "确认停止服务" : "确认平稳重启", role: action == "stop" ? .destructive : nil) {
                    pendingServiceAction = nil
                    Task { await store.serviceAction(action) }
                }
                Button("取消", role: .cancel) { pendingServiceAction = nil }
            }
        } message: {
            Text(serviceConfirmationMessage)
        }
    }

    private func statusHero(_ status: ServiceStatus) -> some View {
        HStack(spacing: 22) {
            ZStack {
                Circle().fill(Color.white.opacity(0.13)).frame(width: 68, height: 68)
                Image(systemName: status.runtime.ready ? "checkmark.shield.fill" : "pause.circle.fill")
                    .font(.system(size: 32, weight: .semibold))
                    .foregroundStyle(status.runtime.ready ? Color(hex: 0x60D6C8) : Color.white.opacity(0.75))
            }
            VStack(alignment: .leading, spacing: 7) {
                Text(status.title)
                    .font(.system(size: 24, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                if let progress = status.startupDescription {
                    Text(progress).font(.caption).foregroundStyle(.white.opacity(0.9))
                }
                if let message = store.serviceObservationMessage {
                    Text(message).font(.caption).foregroundStyle(.white.opacity(0.9))
                }
                let service = [status.launchAgentInstalled ? "启动项已安装" : "启动项未安装",
                               "配置 r\(status.runtime.configRevision)",
                               status.runtime.runtimeVersion.map { "v" + $0 }].compactMap { $0 }.joined(separator: " · ")
                let cli = status.runtime.codexRuntime.map { codex in
                    if status.runtime.running, let version = codex.actualCliVersion {
                        return "CLI \(version)"
                    }
                    return "CLI 待运行确认"
                }
                ViewThatFits(in: .horizontal) {
                    Text([service, cli].compactMap { $0 }.joined(separator: " · ")).fixedSize()
                    VStack(alignment: .leading, spacing: 4) {
                        Text(service)
                        if let cli { Text(cli) }
                    }.fixedSize(horizontal: false, vertical: true)
                }
                .font(.caption)
                .foregroundStyle(Color.white.opacity(0.72))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 10) {
                Button {
                    if status.runtime.running {
                        pendingServiceAction = "restart"
                    } else {
                        Task { await store.serviceAction("start") }
                    }
                } label: {
                    Label(status.isStarting ? "正在启动" : status.runtime.running ? "平稳重启" : "启动服务", systemImage: status.isStarting ? "hourglass" : status.runtime.running ? "arrow.clockwise" : "play.fill")
                }
                .disabled(status.isStarting || status.lifecycle == "UNKNOWN" || status.lifecycle == "RECOVERY_REQUIRED")
                .buttonStyle(ServiceButtonStyle(primary: true))
                if status.runtime.running {
                    Button(role: .destructive) {
                        pendingServiceAction = "stop"
                    } label: {
                        Label("停止", systemImage: "stop.fill")
                    }
                    .buttonStyle(ServiceButtonStyle(primary: false))
                }
            }.fixedSize()
        }
        .padding(24)
        .background(LinearGradient(colors: [AppPalette.navy, Color(hex: 0x24527B)], startPoint: .leading, endPoint: .trailing))
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .shadow(color: AppPalette.navy.opacity(0.16), radius: 16, y: 8)
    }

    private func loginAutoStartControl(_ status: ServiceStatus) -> some View {
        SectionCard(
            title: "登录与启动",
            subtitle: "登录 Mac 后可自动启动服务，控制台仍由你手动打开。",
            accent: AppPalette.teal
        ) {
            SwitchActionRow(
                accessibilityTitle: "登录后自动启动 Bridge",
                accessibilityHint: loginAutoStartDetail(status),
                tint: AppPalette.teal,
                presentation: .card,
                isOn: Binding(
                    get: { status.loginAutoStartEnabled == true },
                    set: { enabled in Task { await store.setLoginAutoStart(enabled) } }
                )
            ) {
                HStack(alignment: .center, spacing: 18) {
                    Image(systemName: "power.circle.fill")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(AppPalette.teal)
                        .frame(width: 44, height: 44)
                        .background(AppPalette.tealSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    VStack(alignment: .leading, spacing: 4) {
                        Text("登录后自动启动 Bridge")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(AppPalette.navy)
                        Text(loginAutoStartDetail(status))
                            .font(.caption)
                            .foregroundStyle(status.loginAutoStartEnabled == nil ? AppPalette.amber : AppPalette.slate)
                    }
                    Spacer(minLength: 16)
                    VStack(alignment: .trailing, spacing: 9) {
                        StatusBadge(text: status.launchAgentLoaded ? "启动项已加载" : "启动项未加载",
                                    tone: status.launchAgentLoaded ? .success : .neutral)
                            .fixedSize()
                        Text(loginAutoStartLabel(status))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(status.loginAutoStartEnabled == true ? AppPalette.teal : AppPalette.slate)
                    }
                }
            }
            .disabled(store.isBusy || !status.launchAgentInstalled || status.loginAutoStartEnabled == nil)
        }
    }

    private func loginAutoStartLabel(_ status: ServiceStatus) -> String {
        guard let enabled = status.loginAutoStartEnabled else { return "状态不可识别" }
        return enabled ? "已开启" : "已关闭"
    }

    private func loginAutoStartDetail(_ status: ServiceStatus) -> String {
        guard status.launchAgentInstalled else { return "尚未安装启动项，请通过 personal:install 安装。" }
        guard status.loginAutoStartEnabled != nil else { return "启动项格式无法安全识别，请重新安装后再配置。" }
        return "仅影响下次登录，不会停止、启动或重启当前服务；重新部署会保留此选择。"
    }

    private func memberSettings(_ runtime: RuntimeStatus) -> some View {
        let usage = runtime.members
        let enabled = store.boolValue(["members", "enabled"])
        return SectionCard(title: "企微私聊", subtitle: usage?.enabled == true ? "当前配置已开启" : "当前配置已关闭", accent: AppPalette.teal) {
            SettingToggle(title: "接收私聊消息", detail: "可见范围由企微后台管理。所有人使用相同权限，关闭后暂停回复所有人的私聊消息。",
                          tint: AppPalette.teal, isOn: binding(["members", "enabled"]))
            if let usage, usage.enabled || usage.total > 0 {
                HStack(spacing: 20) {
                    Text("累计对话 \(usage.total)")
                    Text("运行中 \(usage.active)" + (usage.maxConcurrentUsers.map { " / \($0)" } ?? ""))
                    Text("排队中 \(usage.queued)")
                }
                .monospacedDigit()
            }
            if enabled {
                HStack {
                    Text("每人有独立会话，同一人的问题按顺序回复。")
                    Spacer()
                    Button("调整模型与推理…", action: openModels)
                }
                HStack {
                    Text("已应用 · 技能 \(SharingKind.skills.selections(store.snapshot?.config).count) 项，工具 \(SharingKind.tools.selections(store.snapshot?.config).count) 项")
                    Spacer()
                    Button("查看共享范围…", action: openAccess)
                }
                Text(runtime.proactiveSendEnabled
                    ? "回复到期后，符合条件的结果会发到原私聊。"
                    : "只能被动回复。窗口过期后，提问人可回复“查看结果”领取。")
                    .foregroundStyle(.secondary)
            }
            Text("这里只编辑草稿。请到“变更与回滚”预览并应用。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func settings(_ runtime: RuntimeStatus) -> some View {
        SectionCard(title: "对话与交付", subtitle: "普通消息在原私聊流式回复。追问时等待用户直接补充。", accent: AppPalette.purple) {
            HStack(spacing: 8) {
                StatusBadge(text: runtime.proactiveSendEnabled ? "可主动通知" : "仅可被动回复",
                            tone: runtime.proactiveSendEnabled ? .success : .neutral)
                StatusBadge(text: "等待补充 \(runtime.tasks.waitingInput)", tone: .blue)
                Spacer()
                Button("调整文件发送…", action: openDelivery)
            }
            if let output = runtime.messageOutput {
                let active = output.activeFileAckTimeoutMs.map(formattedMessageDuration) ?? "待确认"
                Text("文件回执等待 · 当前生效 \(active)   /   配置 \(formattedMessageDuration(output.fileAckTimeoutMs))")
                    .font(.callout).foregroundStyle(AppPalette.slate)
            }
        }
    }

    private func inputBatchOverview(_ inputBatches: RuntimeInputBatchSummary) -> some View {
        SectionCard(
            title: "输入合并",
            subtitle: inputBatches.enabled
                ? "已启用：静默 \(formattedMessageDuration(inputBatches.quietWindowMs))，最长 \(formattedMessageDuration(inputBatches.hardWindowMs))，媒体等待 \(formattedMessageDuration(inputBatches.mediaWaitMs))"
                : "当前正式配置关闭；新输入保持即时提交",
            accent: inputBatches.healthIssues == 0 ? AppPalette.teal : AppPalette.amber
        ) {
            HStack(spacing: 8) {
                StatusBadge(text: inputBatches.enabled ? "已启用" : "已关闭", tone: inputBatches.enabled ? .success : .neutral)
                StatusBadge(text: "每批最多 \(inputBatches.maxItems) 条", tone: .blue)
                StatusBadge(
                    text: inputBatches.healthIssues == 0 ? "健康" : "异常 \(inputBatches.healthIssues)",
                    tone: inputBatches.healthIssues == 0 ? .success : .warning
                )
            }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 4), spacing: 12) {
                MetricCard(label: "收集输入", value: "\(inputBatches.open)", detail: "OPEN", icon: "text.badge.plus", tint: AppPalette.blue)
                MetricCard(label: "等待媒体", value: "\(inputBatches.waitingMedia)", detail: "WAITING_MEDIA", icon: "paperclip.badge.ellipsis", tint: AppPalette.amber)
                MetricCard(label: "24 小时失败", value: "\(inputBatches.failedLast24Hours)", detail: "未执行或未完整执行", icon: "xmark.circle.fill", tint: AppPalette.red)
                MetricCard(label: "24 小时中断", value: "\(inputBatches.interruptedLast24Hours)", detail: "重启或停止保护", icon: "pause.circle.fill", tint: AppPalette.purple)
            }
            InlineNotice(
                icon: "lock.shield",
                text: "计数来自本地 SQLite 聚合；运行概览不读取或展示消息正文、附件名和内部完整 ID。",
                tone: .blue
            )
        }
    }

    private func binding(_ path: [String]) -> Binding<Bool> {
        Binding(get: { store.boolValue(path) }, set: { store.setBool(path, value: $0) })
    }

    private var serviceConfirmationTitle: String {
        pendingServiceAction == "stop" ? "确认停止 Bridge 服务？" : "确认平稳重启 Bridge 服务？"
    }

    private var serviceConfirmationMessage: String {
        let tasks = store.snapshot?.service.runtime.tasks
        let active = tasks?.activeTasks ?? 0
        let queued = tasks?.queuedTasks ?? 0
        if active + queued > 0 {
            return "正在回复 \(active) 次对话，另有 \(queued) 次排队中。继续操作可能会中断回复。"
        }
        return pendingServiceAction == "stop"
            ? "服务停止后，企微消息不会被处理，直到再次启动。"
            : "服务会短暂重启，并重新加载当前正式配置。"
    }
}

private struct SettingToggle: View {
    let title: String
    let detail: String
    let tint: Color
    @Binding var isOn: Bool
    var body: some View {
        LabeledSwitchRow(
            title: title,
            detail: detail,
            tint: tint,
            presentation: .card,
            isOn: $isOn
        )
    }
}

private struct EnginePreferencesView: View {
    @ObservedObject var store: BridgeStore

    private let executionLimitRange = 600_000...7_200_000

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                PageHeader(title: "Codex 与模型", subtitle: "为所有企微私聊统一设置模型、同时处理人数、队列和执行时限")
                EngineIdentityCard(store: store)
                ModelSettingsCard(store: store)
                executionLimits
            }
            .consolePagePadding()
        }
    }

    private var executionLimits: some View {
        SectionCard(
            title: "全局执行设置",
            subtitle: "不同同事可以同时提问，同一人的问题按顺序处理。等待补充或发送文件时，其他人可以先开始。",
            accent: AppPalette.amber
        ) {
            ConsoleStepper("同时处理人数", value: $store.maxConcurrentUsers, in: 1...8, editingUnit: "人") {
                HStack {
                    Text("同时处理人数")
                    Text("1–8 人，默认 3 人").font(.caption).foregroundStyle(AppPalette.slate)
                    Spacer()
                    Text("\(store.maxConcurrentUsers) 人").monospacedDigit()
                }
            }
            Divider()
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("单次对话时限")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(AppPalette.navy)
                    Text("默认 30 分钟，等待用户补充的时间另计")
                        .font(.caption)
                        .foregroundStyle(AppPalette.slate)
                }
                Spacer(minLength: 12)
                StatusBadge(text: formattedMessageDuration(taskExecutionLimitMs), tone: .warning)
            }

            Picker("单次对话时限", selection: taskExecutionLimitPreset) {
                Text("10 分钟").tag("short")
                Text("30 分钟 · 默认").tag("recommended")
                Text("60 分钟").tag("long")
                Text("自定义").tag("custom")
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            if taskExecutionLimitPreset.wrappedValue == "custom" {
                if executionLimitRange.contains(taskExecutionLimitMs) {
                    ConsoleStepper("高级自定义", value: taskExecutionLimitValue, in: executionLimitRange, step: 300_000) {
                        HStack(spacing: 12) {
                            Text("高级自定义")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(AppPalette.navy)
                            Spacer()
                            Text(formattedMessageDuration(taskExecutionLimitMs))
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(AppPalette.blue)
                        }
                    }
                    .padding(.vertical, 9)
                    .overlay(alignment: .bottom) { Divider() }
                    Text("控制台允许 10–120 分钟，按 5 分钟调整；配置文件的兼容范围保持不变。")
                        .font(.caption)
                        .foregroundStyle(AppPalette.slate)
                } else {
                    InlineNotice(
                        icon: "exclamationmark.triangle.fill",
                        text: "当前导入值为 \(formattedMessageDuration(taskExecutionLimitMs))，超出控制台建议范围。选择任一预设即可安全调整，现有草稿不会被自动改写。",
                        tone: .warning
                    )
                }
            }

            InlineNotice(
                icon: "clock.badge.exclamationmark",
                text: "同一次对话中的处理时间累计计算。等待用户补充时暂停计时。",
                tone: .blue
            )
            ConsoleStepper("最多排队", value: setting(["limits", "maxQueuedTasks"], 5), in: 1...100, editingUnit: "次对话") {
                HStack {
                    Text("最多排队")
                    Spacer()
                    Text("\(store.intValue(["limits", "maxQueuedTasks"], fallback: 5)) 次对话").monospacedDigit()
                }
            }
            InlineNotice(
                icon: "checkmark.shield",
                text: "修改保存在草稿中，可到“变更与回滚”预览并应用。正在处理的对话保持原设置。",
                tone: .neutral
            )
        }
    }

    private func setting(_ path: [String], _ fallback: Int) -> Binding<Int> {
        Binding(get: { store.intValue(path, fallback: fallback) }, set: { store.setInt(path, value: $0) })
    }

    private var taskExecutionLimitMs: Int {
        store.intValue(["codex", "turnTimeoutMs"], fallback: 1_800_000)
    }

    private var taskExecutionLimitValue: Binding<Int> {
        Binding(
            get: { taskExecutionLimitMs },
            set: { store.setInt(["codex", "turnTimeoutMs"], value: $0) }
        )
    }

    private var taskExecutionLimitPreset: Binding<String> {
        Binding(
            get: {
                switch taskExecutionLimitMs {
                case 600_000: return "short"
                case 1_800_000: return "recommended"
                case 3_600_000: return "long"
                default: return "custom"
                }
            },
            set: { preset in
                let value: Int
                switch preset {
                case "short": value = 600_000
                case "recommended": value = 1_800_000
                case "long": value = 3_600_000
                default: value = 5_400_000
                }
                store.setInt(["codex", "turnTimeoutMs"], value: value)
            }
        )
    }

}

private struct ChangesView: View {
    @ObservedObject var store: BridgeStore
    @State private var confirmApply = false
    @State private var confirmDiscard = false
    @State private var rollbackRevision: Int?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    PageHeader(title: "变更与回滚", subtitle: "先核对差异再应用。服务重启检查失败时会尝试恢复原配置。")
                    Spacer()
                    if store.hasChanges { StatusBadge(text: "有未应用修改", tone: .warning) }
                }
                changeActions
                if let preview = store.preview {
                    ConfigChangePreviewPanel(preview: preview)
                        .id(preview.changeDigest)
                }
                if let result = store.lastApplyResult { receiptCard(result) }
                historyCard
            }
            .consolePagePadding()
        }
        .confirmationDialog("确认应用这组配置变更？", isPresented: $confirmApply) {
            Button("应用并执行健康检查") { Task { await store.applyChanges() } }
                .disabled(!store.canApply)
            Button("取消", role: .cancel) {}
        } message: {
            Text(applyConfirmationMessage)
        }
        .confirmationDialog("放弃所有未应用草稿？", isPresented: $confirmDiscard) {
            Button("放弃草稿", role: .destructive) { store.resetDraft() }
            Button("继续编辑", role: .cancel) {}
        } message: {
            Text("将恢复到上次同步的配置 r\(store.revision)。所有未应用的修改都将丢失，运行中的服务不受影响。")
        }
        .confirmationDialog("确认恢复历史修订？", isPresented: Binding(
            get: { rollbackRevision != nil },
            set: { if !$0 { rollbackRevision = nil } }
        )) {
            if let revision = rollbackRevision {
                Button("恢复 r\(revision)") {
                    rollbackRevision = nil
                    Task { await store.rollback(to: revision) }
                }
            }
            Button("取消", role: .cancel) { rollbackRevision = nil }
        } message: {
            Text("历史内容会作为新的递增修订应用，不会覆盖审计链。")
        }
    }

    private var changeActions: some View {
        SectionCard(title: "待应用草稿", subtitle: "配置修订 r\(store.revision) · 请在没有对话排队或处理时应用", accent: AppPalette.amber) {
            HStack {
                VStack(alignment: .leading, spacing: 5) {
                    Text(store.hasChanges ? "草稿与当前配置存在差异" : "草稿与当前配置一致")
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(AppPalette.navy)
                    if let reason = store.snapshot?.configurationBlocker {
                        Text(reason)
                            .font(.caption).foregroundStyle(AppPalette.red)
                    }
                    if store.draftConflict {
                        Text("正式配置已在其他位置更新。当前草稿不能直接应用；请放弃草稿后重新配置。")
                            .font(.caption).foregroundStyle(AppPalette.red)
                    }
                }
                Spacer()
                Button("放弃草稿") { confirmDiscard = true }
                    .disabled(!store.hasChanges)
                Button("生成变更清单") { Task { await store.previewChanges() } }
                    .buttonStyle(.borderedProminent).tint(AppPalette.blue)
                    .disabled(!store.hasChanges || store.draftConflict)
                Button("确认应用") { confirmApply = true }
                    .buttonStyle(.borderedProminent).tint(AppPalette.teal).disabled(!store.canApply)
            }
        }
    }

    private var historyCard: some View {
        SectionCard(title: "配置历史", subtitle: "保留上一次成功变更前的配置", accent: AppPalette.purple) {
            if store.history.isEmpty { Text("暂无历史修订。完成首次变更后会生成备份。").foregroundStyle(AppPalette.slate) }
            ForEach(store.history) { entry in
                HStack {
                    Image(systemName: "clock.arrow.circlepath").foregroundStyle(AppPalette.purple)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("修订 r\(entry.revision)").font(.system(size: 13, weight: .semibold)).foregroundStyle(AppPalette.navy)
                        Text("\(entry.createdAt) · \(entry.digest.prefix(12))")
                            .font(.caption2.monospaced()).foregroundStyle(AppPalette.slate)
                    }
                    Spacer()
                    Button("恢复") { rollbackRevision = entry.revision }
                        .disabled(store.snapshot?.canApply != true || store.hasChanges || store.draftConflict)
                }
                .padding(.vertical, 6)
                Divider()
            }
        }
    }

    private func receiptCard(_ result: ConfigApplyResult) -> some View {
        SectionCard(title: "最近一次配置回执", subtitle: "回执已由正式配置回读验证", accent: AppPalette.teal) {
            HStack(spacing: 18) {
                Label("r\(result.currentRevision) → r\(result.nextRevision)", systemImage: "checkmark.seal.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AppPalette.teal)
                Text("\(result.changes.count) 项变更")
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
                Text(result.serviceRestarted ? "服务已重启并通过检查" : "服务未运行，无需重启")
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
                Spacer()
                Text(String(result.candidateDigest.prefix(12)))
                    .font(.caption2.monospaced())
                    .foregroundStyle(AppPalette.slate)
                    .textSelection(.enabled)
            }
        }
    }

    private var applyConfirmationMessage: String {
        guard let preview = store.preview else { return "尚未生成有效预览。" }
        let highRisk = preview.changes.filter { $0.risk == "high" }.count
        let riskText = highRisk > 0 ? "其中 \(highRisk) 项为高风险变更。" : ""
        let retention = preview.changes.contains(where: \.shortensFileRetention)
            ? "缩短保留期后，服务启动时可能立即删除到期的历史文件。回滚配置无法找回已删除的文件。" : ""
        return "将应用 \(preview.changes.count) 项变更。\(riskText)\(retention)运行中的服务将重启，健康检查失败时会尝试恢复原配置。"
    }
}

struct ConfigChangePreviewPanel: View {
    let preview: ConfigPreview

    @State private var isExpanded = false
    @State private var showsTechnicalFields = false

    init(preview: ConfigPreview, initiallyExpanded: Bool = false) {
        self.preview = preview
        _isExpanded = State(initialValue: initiallyExpanded)
    }

    private var prioritizedChanges: [ConfigChangePresentation] {
        ConfigChangePresenter.prioritized(
            ConfigChangePresenter.presentations(for: preview.changes, candidate: preview.candidate)
        )
    }

    private var primaryChange: ConfigChangePresentation? {
        prioritizedChanges.first
    }

    private var remainingChanges: [ConfigChangePresentation] {
        Array(prioritizedChanges.dropFirst())
    }

    private var remainingGroups: [ConfigChangePresentationGroup] {
        ConfigChangePresenter.groups(for: remainingChanges)
    }

    var body: some View {
        SectionCard(
            title: "变更清单",
            subtitle: "r\(preview.currentRevision) → r\(preview.nextRevision) · 后端确认 \(preview.changes.count) 项精确差异",
            accent: AppPalette.blue
        ) {
            if let primaryChange {
                primaryChangeView(primaryChange)
                if !remainingChanges.isEmpty {
                    remainingDisclosure
                }
                technicalFieldControl
            } else {
                Text("无实质变更。")
                    .font(.system(size: 13))
                    .foregroundStyle(AppPalette.slate)
            }

            if !preview.configurationWarnings.orEmpty.isEmpty || !preview.inventoryWarnings.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(preview.configurationWarnings.orEmpty, id: \.self) { warning in
                        InlineNotice(icon: "exclamationmark.triangle", text: warning, tone: .warning)
                    }
                    ForEach(preview.inventoryWarnings, id: \.self) { warning in
                        InlineNotice(icon: "exclamationmark.triangle", text: warning, tone: .warning)
                    }
                }
            }
        }
    }

    private func primaryChangeView(_ change: ConfigChangePresentation) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(prioritizedChanges.count == 1 ? "配置变化" : "最需要关注的变化")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(AppPalette.slate)
                    Text(change.context)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(AppPalette.navy)
                }
                Spacer()
                StatusBadge(text: riskText(change.risk), tone: riskTone(change.risk))
            }

            valueComparison(change, includesTitle: true, emphasized: true)

            if let impact = change.impact {
                Text(impact)
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !change.isKnownField {
                Label("暂无专用字段名称，已保留技术路径供核对。", systemImage: "info.circle")
                    .font(.caption)
                    .foregroundStyle(AppPalette.amber)
            }
            if showsTechnicalFields {
                technicalPath(change.path)
            }
        }
        .padding(14)
        .background(AppPalette.rowSurface)
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(AppPalette.line))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private var remainingDisclosure: some View {
        VStack(alignment: .leading, spacing: 0) {
            Divider()
                .padding(.top, 2)

            FullWidthActionRow {
                withAnimation(.easeInOut(duration: 0.18)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(alignment: .center, spacing: 14) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(isExpanded ? "已展开全部配置变化" : "另外 \(remainingChanges.count) 项变化已折叠")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AppPalette.navy)
                        Text(ConfigChangePresenter.groupSummary(for: remainingChanges))
                            .font(.caption2)
                            .foregroundStyle(AppPalette.slate)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 12)
                    Label(
                        isExpanded ? "收起详细变更" : "展开其余 \(remainingChanges.count) 项",
                        systemImage: isExpanded ? "chevron.up" : "chevron.down"
                    )
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(AppPalette.blue)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(AppPalette.blueSoft)
                    .overlay(RoundedRectangle(cornerRadius: 7).stroke(AppPalette.blue.opacity(0.22)))
                    .clipShape(RoundedRectangle(cornerRadius: 7))
                }
            }
            .padding(.vertical, 4)
            .accessibilityLabel(isExpanded ? "收起详细变更" : "展开其余 \(remainingChanges.count) 项")
            .accessibilityValue(isExpanded ? "已展开" : "已折叠")

            if isExpanded {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(remainingGroups) { group in
                        VStack(alignment: .leading, spacing: 0) {
                            HStack {
                                Text(group.section.title)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(AppPalette.navy)
                                Spacer()
                                Text("\(group.changes.count) 项")
                                    .font(.caption2)
                                    .foregroundStyle(AppPalette.slate)
                            }
                            .padding(.bottom, 6)

                            ForEach(group.changes) { change in
                                changeRow(change)
                            }
                        }
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private func changeRow(_ change: ConfigChangePresentation) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(change.context)
                        .font(.caption2)
                        .foregroundStyle(AppPalette.slate)
                    Text(change.title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(AppPalette.navy)
                }
                Spacer()
                StatusBadge(text: riskText(change.risk), tone: riskTone(change.risk))
            }

            valueComparison(change, includesTitle: false, emphasized: false)

            if let impact = change.impact {
                Text(impact)
                    .font(.caption2)
                    .foregroundStyle(AppPalette.slate)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !change.isKnownField {
                Text("未识别字段；请通过技术路径核对。")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(AppPalette.amber)
            }
            if showsTechnicalFields {
                technicalPath(change.path)
            }
        }
        .padding(.vertical, 10)
        .overlay(alignment: .bottom) { Divider() }
    }

    @ViewBuilder
    private func valueComparison(
        _ change: ConfigChangePresentation,
        includesTitle: Bool,
        emphasized: Bool
    ) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if includesTitle {
                    Text(change.title)
                        .font(.system(size: 13))
                        .foregroundStyle(AppPalette.slate)
                        .frame(minWidth: 76, alignment: .leading)
                }
                Text(change.beforeText)
                    .font(.system(size: emphasized ? 15 : 13))
                    .foregroundStyle(AppPalette.slate)
                    .strikethrough()
                    .textSelection(.enabled)
                Image(systemName: "arrow.right")
                    .font((emphasized ? Font.caption : Font.caption2).weight(.semibold))
                    .foregroundStyle(AppPalette.slate)
                Text(change.afterText)
                    .font(.system(size: emphasized ? 16 : 13, weight: .semibold))
                    .foregroundStyle(AppPalette.blue)
                    .textSelection(.enabled)
            }
            .fixedSize(horizontal: true, vertical: false)

            VStack(alignment: .leading, spacing: 7) {
                if includesTitle {
                    Text(change.title)
                        .font(.system(size: 13))
                        .foregroundStyle(AppPalette.slate)
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("原值")
                        .foregroundStyle(AppPalette.slate)
                        .frame(width: 38, alignment: .leading)
                    Text(change.beforeText)
                        .foregroundStyle(AppPalette.slate)
                        .strikethrough()
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("新值")
                        .foregroundStyle(AppPalette.slate)
                        .frame(width: 38, alignment: .leading)
                    Text(change.afterText)
                        .fontWeight(.semibold)
                        .foregroundStyle(AppPalette.blue)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.system(size: emphasized ? 14 : 13))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(change.title)，从 \(change.beforeText) 变更为 \(change.afterText)")
    }

    private var technicalFieldControl: some View {
        FullWidthActionRow(minHeight: 40) {
            withAnimation(.easeInOut(duration: 0.15)) {
                showsTechnicalFields.toggle()
            }
        } label: {
            HStack(spacing: 8) {
                Label("技术路径仅用于排错，不再作为主要配置名称。", systemImage: "curlybraces.square")
                    .font(.caption2)
                    .foregroundStyle(AppPalette.slate)
                Spacer()
                Label(
                    showsTechnicalFields ? "隐藏技术字段" : "显示技术字段",
                    systemImage: showsTechnicalFields ? "chevron.up" : "chevron.down"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(AppPalette.blue)
            }
            .padding(.horizontal, 8)
        }
        .accessibilityLabel(showsTechnicalFields ? "隐藏技术字段" : "显示技术字段")
        .accessibilityValue(showsTechnicalFields ? "已显示" : "已隐藏")
    }

    private func technicalPath(_ path: String) -> some View {
        Text(path)
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(AppPalette.slate)
            .textSelection(.enabled)
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(AppPalette.canvas)
            .clipShape(RoundedRectangle(cornerRadius: 7))
    }

    private func riskText(_ risk: String) -> String {
        switch risk {
        case "high": return "高风险"
        case "medium": return "中风险"
        default: return "低风险"
        }
    }

    private func riskTone(_ risk: String) -> StatusBadge.Tone {
        switch risk {
        case "high": return .danger
        case "medium": return .warning
        default: return .blue
        }
    }
}

private extension Optional where Wrapped == [String] {
    var orEmpty: [String] { self ?? [] }
}

private struct DiagnosticCenterView: View {
    @ObservedObject var store: BridgeStore
    @State private var windowMinutes = 60
    @State private var includeScreenshot = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .top) {
                    PageHeader(title: "诊断中心", subtitle: "本机结构化日志、确定性分析与脱敏问题包")
                    Spacer()
                    Button { Task { await store.recordRecentIssue() } } label: {
                        Label("记录刚才的问题", systemImage: "bookmark.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(AppPalette.amber)
                    Button { Task { await store.refreshDiagnostics() } } label: {
                        Label("刷新状态", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .buttonStyle(.bordered)
                }

                InlineNotice(
                    icon: "lock.shield",
                    text: "日志仅保存在本机；诊断包不包含提示词、消息正文、结果正文、工具参数、凭据或附件地址。",
                    tone: .success
                )

                MemberMetricsCard(store: store)
                if let health = store.diagnosticHealth {
                    HStack(spacing: 12) {
                        MetricCard(
                            label: "诊断状态",
                            value: healthStateText(health.state),
                            detail: health.enhancedUntil == nil ? "标准记录" : "增强记录中",
                            icon: health.state == "healthy" ? "checkmark.shield.fill" : "exclamationmark.triangle.fill",
                            tint: health.state == "healthy" ? AppPalette.teal : AppPalette.amber
                        )
                        MetricCard(
                            label: "本地日志",
                            value: byteText(health.totalBytes),
                            detail: "上限 \(health.maxTotalMiB) MiB",
                            icon: "internaldrive.fill",
                            tint: AppPalette.blue
                        )
                        MetricCard(
                            label: "保留周期",
                            value: "\(health.retentionDays) 天",
                            detail: "单文件 \(health.maxFileMiB) MiB",
                            icon: "clock.arrow.circlepath",
                            tint: AppPalette.purple
                        )
                    }

                    SectionCard(title: "采集来源", subtitle: "Bridge、控制台与 wecom-cli 汇聚到同一诊断视图", accent: AppPalette.teal) {
                        ForEach(health.sources) { source in
                            HStack(spacing: 12) {
                                Image(systemName: sourceIcon(source.source))
                                    .foregroundStyle(source.files > 0 ? AppPalette.teal : AppPalette.slate)
                                    .frame(width: 24)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(sourceName(source.source)).font(.system(size: 13, weight: .semibold)).foregroundStyle(AppPalette.navy)
                                    Text(source.lastEventAt.map { "最近记录 \($0)" } ?? "尚无记录")
                                        .font(.caption2).foregroundStyle(AppPalette.slate).lineLimit(1)
                                }
                                Spacer()
                                Text("\(source.files) 个文件 · \(byteText(source.bytes))")
                                    .font(.caption).foregroundStyle(AppPalette.slate)
                                StatusBadge(text: source.files > 0 ? "已接入" : "待产生", tone: source.files > 0 ? .success : .neutral)
                            }
                            .padding(.vertical, 6)
                            Divider()
                        }
                    }

                    if !health.warnings.isEmpty {
                        ForEach(health.warnings, id: \.self) { warning in
                            InlineNotice(icon: "exclamationmark.triangle", text: warning, tone: .warning)
                        }
                    }
                } else {
                    InlineNotice(icon: "info.circle", text: "进入本页后会读取本机诊断状态。", tone: .neutral)
                }

                SectionCard(title: "分析与导出", subtitle: "规则分析不调用模型；导出文件固定写入受控 diagnostics 目录", accent: AppPalette.blue) {
                    HStack(spacing: 12) {
                        Picker("时间范围", selection: $windowMinutes) {
                            Text("最近 10 分钟").tag(10)
                            Text("最近 1 小时").tag(60)
                            Text("最近 24 小时").tag(1_440)
                        }
                        .pickerStyle(.segmented)
                        .frame(maxWidth: 420)
                        Spacer()
                        Button { Task { await store.analyzeDiagnostics(windowMinutes: windowMinutes) } } label: {
                            Label("分析", systemImage: "sparkle.magnifyingglass")
                        }
                        .buttonStyle(.bordered)
                        Button { Task { await store.exportDiagnostics(windowMinutes: windowMinutes, includeScreenshot: includeScreenshot) } } label: {
                            Label("导出脱敏包", systemImage: "shippingbox.fill")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(AppPalette.blue)
                    }

                    HStack(spacing: 10) {
                        Toggle("附带当前控制台截图", isOn: $includeScreenshot)
                            .toggleStyle(.switch)
                            .fixedSize()
                        Text("默认关闭；截图可能包含当前页面可见信息，仅在你显式开启时加入诊断包。")
                            .font(.caption)
                            .foregroundStyle(AppPalette.slate)
                        Spacer()
                    }

                    if let analysis = store.diagnosticAnalysis {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text(analysis.summary).font(.system(size: 13, weight: .semibold)).foregroundStyle(AppPalette.navy)
                                Spacer()
                                Text("事件 \(analysis.eventsRead) · 错误 \(analysis.errors) · 警告 \(analysis.warnings)")
                                    .font(.caption).foregroundStyle(AppPalette.slate)
                            }
                            ForEach(analysis.findings) { finding in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        StatusBadge(text: severityText(finding.severity), tone: severityTone(finding.severity))
                                        Text(finding.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(AppPalette.navy)
                                        Spacer()
                                        if finding.count > 0 { Text("×\(finding.count)").font(.caption).foregroundStyle(AppPalette.slate) }
                                    }
                                    Text(finding.evidence).font(.caption).foregroundStyle(AppPalette.slate).textSelection(.enabled)
                                    Text("建议：\(finding.recommendation)").font(.caption).foregroundStyle(AppPalette.navy).textSelection(.enabled)
                                }
                                .padding(12)
                                .background(AppPalette.rowSurface)
                                .clipShape(RoundedRectangle(cornerRadius: 10))
                            }
                        }
                    }

                    if let bundle = store.lastDiagnosticBundle {
                        HStack(spacing: 12) {
                            Image(systemName: "checkmark.seal.fill").foregroundStyle(AppPalette.teal)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(bundle.bundleId).font(.system(size: 12, weight: .semibold, design: .monospaced)).foregroundStyle(AppPalette.navy)
                                Text("\(byteText(bundle.sizeBytes)) · SHA-256 \(bundle.sha256.prefix(12))…\(bundle.screenshotIncluded ? " · 已含截图" : "")")
                                    .font(.caption2).foregroundStyle(AppPalette.slate)
                            }
                            Spacer()
                            Button("在 Finder 中显示") {
                                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: bundle.filePath)])
                            }
                            .buttonStyle(.bordered)
                        }
                        .padding(12)
                        .background(AppPalette.tealSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }

                SectionCard(title: "增强诊断", subtitle: "临时提升 Bridge 记录粒度，到期自动恢复；共享范围保持不变", accent: AppPalette.purple) {
                    HStack {
                        if let until = store.diagnosticHealth?.enhancedUntil {
                            StatusBadge(text: "已开启", tone: .purple)
                            Text("自动结束：\(until)").font(.caption).foregroundStyle(AppPalette.slate)
                            Spacer()
                            Button("立即关闭") { Task { await store.setEnhancedDiagnostics(minutes: nil) } }
                                .buttonStyle(.bordered)
                        } else {
                            Text("复现偶发问题前开启；默认日志仍保留错误与关键生命周期事件。")
                                .font(.caption).foregroundStyle(AppPalette.slate)
                            Spacer()
                            Button("开启 10 分钟") { Task { await store.setEnhancedDiagnostics(minutes: 10) } }
                                .buttonStyle(.bordered)
                            Button("开启 30 分钟") { Task { await store.setEnhancedDiagnostics(minutes: 30) } }
                                .buttonStyle(.bordered)
                        }
                    }
                }
            }
            .consolePagePadding()
        }
        .task {
            if store.diagnosticHealth == nil { await store.refreshDiagnostics() }
        }
    }

    private func byteText(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    private func healthStateText(_ state: String) -> String {
        switch state { case "healthy": return "正常"; case "degraded": return "需关注"; default: return "待产生" }
    }

    private func sourceName(_ source: String) -> String {
        switch source { case "bridge": return "Bridge 服务"; case "control-app": return "原生控制台"; case "wecom-cli": return "wecom-cli"; default: return "启动器日志" }
    }

    private func sourceIcon(_ source: String) -> String {
        switch source { case "bridge": return "point.3.connected.trianglepath.dotted"; case "control-app": return "macwindow"; case "wecom-cli": return "bubble.left.and.bubble.right"; default: return "terminal" }
    }

    private func severityText(_ severity: String) -> String {
        switch severity { case "high": return "高"; case "medium": return "中"; case "low": return "低"; default: return "信息" }
    }

    private func severityTone(_ severity: String) -> StatusBadge.Tone {
        switch severity { case "high": return .danger; case "medium": return .warning; case "low": return .blue; default: return .neutral }
    }
}

private struct ReleaseChecksView: View {
    @ObservedObject var store: BridgeStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    PageHeader(title: "上线检查", subtitle: "核对配置、共享范围、Codex App Server 与运行依赖")
                    Spacer()
                    Button { Task { await store.runDoctor() } } label: { Label("运行完整检查", systemImage: "play.circle.fill") }
                        .buttonStyle(.borderedProminent).tint(AppPalette.blue)
                }
                InlineNotice(icon: "info.circle", text: "完整检查会启动 Codex App Server 并创建临时只读线程，但不会启动模型回合，也不会连接企微发送消息。", tone: .blue)
                SectionCard(title: "本机文件环境", subtitle: "单独检查只在本机运行，不连接企微或启动模型。缺少高级组件仍可使用基础功能。", accent: AppPalette.blue) {
                    if let report = store.fileEnvironment {
                        FileEnvironmentView(report: report)
                    }
                    Button { Task { await store.checkFileEnvironment() } } label: {
                        Label(store.fileEnvironment == nil ? "检查文件环境" : "重新检查文件环境", systemImage: "doc.text.magnifyingglass")
                    }
                    .disabled(store.isBusy)
                }
                SectionCard(title: "检查结果", subtitle: "必须项全部通过后才达到可部署条件", accent: AppPalette.teal) {
                    if store.doctorChecks.isEmpty {
                        Text("尚未运行检查。构建阶段仍会执行离线测试与原生 App 编译验证。")
                            .foregroundStyle(AppPalette.slate)
                    }
                    ForEach(store.doctorChecks) { check in
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: check.ok ? "checkmark.circle.fill" : check.required ? "xmark.circle.fill" : "exclamationmark.circle.fill")
                                .foregroundStyle(check.ok ? AppPalette.teal : check.required ? AppPalette.red : AppPalette.amber)
                                .font(.system(size: 17))
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(check.name).font(.system(size: 13, weight: .semibold)).foregroundStyle(AppPalette.navy)
                                    StatusBadge(text: check.required ? "必须" : "可选", tone: check.required ? .blue : .neutral)
                                }
                                Text(check.detail).font(.caption).foregroundStyle(AppPalette.slate).textSelection(.enabled)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 7)
                        Divider()
                    }
                }
                InputBatchDiagnosticsPanel(store: store)
            }
            .consolePagePadding()
        }
        .task {
            if store.inputBatchDiagnostics == nil, store.inputBatchDiagnosticsError == nil {
                await store.refreshInputBatchDiagnostics()
            }
        }
    }
}

private struct InputBatchDiagnosticsPanel: View {
    @ObservedObject var store: BridgeStore

    var body: some View {
        SectionCard(
            title: "输入批次诊断",
            subtitle: "只读检查超时、状态与 Task 关联；所有身份均使用不可逆短引用",
            accent: diagnosticAccent
        ) {
            HStack(spacing: 10) {
                if let diagnostics = store.inputBatchDiagnostics {
                    StatusBadge(
                        text: diagnostics.healthy ? "一致性正常" : "发现 \(diagnostics.summary.healthIssues) 项异常",
                        tone: diagnostics.healthy ? .success : .warning
                    )
                    Text("快照 \(BridgeDateTimeFormat.localShort(diagnostics.capturedAt))")
                        .font(.caption)
                        .foregroundStyle(AppPalette.slate)
                } else {
                    StatusBadge(text: "尚未读取", tone: .neutral)
                }
                Spacer()
                Button {
                    Task { await store.refreshInputBatchDiagnostics() }
                } label: {
                    Label("刷新批次诊断", systemImage: "arrow.triangle.2.circlepath")
                }
                .buttonStyle(.bordered)
                .disabled(store.isBusy)
            }

            if let error = store.inputBatchDiagnosticsError {
                InlineNotice(
                    icon: "exclamationmark.triangle.fill",
                    text: "批次诊断读取失败：\(error)",
                    tone: .warning
                )
            }

            if let diagnostics = store.inputBatchDiagnostics {
                diagnosticSummary(diagnostics)
                issueSummary(diagnostics.issueCounts)

                if diagnostics.entries.isEmpty {
                    InlineNotice(
                        icon: "checkmark.shield.fill",
                        text: "当前没有活动、异常或最近 24 小时内的 Input Batch 记录。",
                        tone: .success
                    )
                } else {
                    VStack(spacing: 8) {
                        ForEach(diagnostics.entries) { entry in
                            InputBatchDiagnosticDisclosureRow(entry: entry)
                        }
                    }
                }
            } else if store.inputBatchDiagnosticsError == nil {
                InlineNotice(icon: "clock", text: "正在读取本地批次状态。", tone: .neutral)
            }

            InlineNotice(
                icon: "eye.slash.fill",
                text: "诊断明细不会返回消息正文、附件名称、URL、本地路径、发送者或会话原始标识。",
                tone: .blue
            )
        }
    }

    private var diagnosticAccent: Color {
        guard let diagnostics = store.inputBatchDiagnostics else { return AppPalette.blue }
        return diagnostics.healthy ? AppPalette.teal : AppPalette.amber
    }

    private func diagnosticSummary(_ diagnostics: InputBatchDiagnosticsSnapshot) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4), spacing: 10) {
            compactMetric("等待补充", value: diagnostics.summary.open, tint: AppPalette.blue)
            compactMetric("等待媒体", value: diagnostics.summary.waitingMedia, tint: AppPalette.amber)
            compactMetric("24 小时失败", value: diagnostics.summary.failedLast24Hours, tint: AppPalette.red)
            compactMetric("24 小时中断", value: diagnostics.summary.interruptedLast24Hours, tint: AppPalette.purple)
        }
    }

    @ViewBuilder
    private func issueSummary(_ counts: InputBatchIssueCounts) -> some View {
        let issues = nonzeroIssueCounts(counts)
        if !issues.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                Text("异常类型")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(AppPalette.navy)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 7) { issueBadges(issues) }
                    VStack(alignment: .leading, spacing: 7) { issueBadges(issues) }
                }
            }
        }
    }

    @ViewBuilder
    private func issueBadges(_ issues: [(String, Int)]) -> some View {
        ForEach(Array(issues.enumerated()), id: \.offset) { _, issue in
            StatusBadge(text: "\(issue.0) \(issue.1)", tone: .warning)
        }
    }

    private func nonzeroIssueCounts(_ counts: InputBatchIssueCounts) -> [(String, Int)] {
        [
            ("OPEN 超时", counts.openOverdue),
            ("媒体超时", counts.mediaOverdue),
            ("SEALED 停留", counts.sealedStale),
            ("Task 缺失", counts.taskLinkMissing),
            ("Task 重复", counts.taskLinkDuplicate),
            ("状态不一致", counts.taskStatusMismatch),
            ("入站跨批次", counts.inboundMultiBatch),
        ].filter { $0.1 > 0 }
    }

    private func compactMetric(_ label: String, value: Int, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption2).foregroundStyle(AppPalette.slate)
            Text("\(value)").font(.system(size: 18, weight: .bold, design: .rounded)).foregroundStyle(tint)
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppPalette.rowSurface)
        .clipShape(RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .combine)
    }
}

private struct InputBatchDiagnosticDisclosureRow: View {
    let entry: InputBatchDiagnosticEntry
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FullWidthActionRow(minHeight: 58, cornerRadius: 10) {
                isExpanded.toggle()
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppPalette.slate)
                        .frame(width: 14)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(entry.batchRef)
                                .font(.system(.caption, design: .monospaced).weight(.semibold))
                                .foregroundStyle(AppPalette.navy)
                            StatusBadge(text: statusLabel(entry.status), tone: statusTone(entry.status))
                            if !entry.issues.isEmpty {
                                StatusBadge(text: "异常 \(entry.issues.count)", tone: .warning)
                            }
                        }
                        Text("\(entry.eventCount) 条事件 · 文字 \(entry.textPartCount) · 附件 \(entry.attachmentCount) · 已持续 \(formattedMessageDuration(entry.ageMs))")
                            .font(.caption)
                            .foregroundStyle(AppPalette.slate)
                    }
                    Spacer(minLength: 12)
                    Text(isExpanded ? "收起" : "详情")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppPalette.blue)
                }
                .padding(.horizontal, 12)
            }
            .accessibilityLabel("批次 \(entry.batchRef)，\(statusLabel(entry.status))")
            .accessibilityHint(isExpanded ? "按下收起诊断详情" : "按下展开诊断详情")

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    diagnosticLine("批次引用", value: entry.batchRef)
                    diagnosticLine("范围引用", value: entry.scopeRef)
                    diagnosticLine("状态持续", value: formattedMessageDuration(entry.statusAgeMs))
                    diagnosticLine("Task 关联", value: "\(entry.taskLinkCount) 个")
                    diagnosticLine("封口原因", value: reasonLabel(entry.sealReason))
                    diagnosticLine("终止原因", value: reasonLabel(entry.terminalReason))
                    if !entry.issues.isEmpty {
                        Text(entry.issues.map(issueLabel).joined(separator: " · "))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(AppPalette.amber)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 40)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppPalette.rowSurface)
            }
        }
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(AppPalette.line))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func diagnosticLine(_ label: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label).font(.caption).foregroundStyle(AppPalette.slate).frame(width: 74, alignment: .leading)
            Text(value).font(.system(.caption, design: .monospaced)).foregroundStyle(AppPalette.navy)
            Spacer(minLength: 0)
        }
    }

    private func statusLabel(_ value: String) -> String {
        switch value {
        case "OPEN": return "等待补充"
        case "WAITING_MEDIA": return "等待媒体"
        case "SEALED": return "已封口"
        case "DISPATCHED": return "已提交对话"
        case "STORED": return "仅保存附件"
        case "FAILED": return "失败"
        case "CANCELLED": return "已取消"
        case "INTERRUPTED": return "已中断"
        default: return value
        }
    }

    private func statusTone(_ value: String) -> StatusBadge.Tone {
        switch value {
        case "FAILED": return .danger
        case "INTERRUPTED": return .warning
        case "OPEN", "WAITING_MEDIA", "SEALED": return .blue
        case "DISPATCHED", "STORED": return .success
        default: return .neutral
        }
    }

    private func issueLabel(_ value: String) -> String {
        switch value {
        case "OPEN_OVERDUE": return "OPEN 超过硬截止"
        case "MEDIA_OVERDUE": return "媒体等待超时"
        case "SEALED_STALE": return "SEALED 长时间未创建 Task"
        case "TASK_LINK_MISSING": return "Task 关联缺失"
        case "TASK_LINK_DUPLICATE": return "Task 重复关联"
        case "TASK_STATUS_MISMATCH": return "状态与 Task 不一致"
        case "INBOUND_MULTI_BATCH": return "同一入站跨批次"
        default: return value
        }
    }

    private func reasonLabel(_ value: String?) -> String {
        guard let value else { return "无" }
        switch value {
        case "QUIET_TIMEOUT": return "静默窗口到期"
        case "HARD_TIMEOUT": return "最长收集到期"
        case "EXPLICIT_RUN": return "显式 /run"
        case "EXPLICIT_EDIT": return "历史编辑请求"
        case "MANUAL_SEND": return "手动提交"
        case "CAPACITY": return "达到容量"
        case "ATTACHMENT_REJECTED": return "附件被拒绝"
        case "PARTIAL_ATTACHMENT_FAILURE": return "部分附件失败"
        case "MEDIA_TIMEOUT": return "媒体等待超时"
        case "PROMPT_TOO_LARGE": return "输入超过限制"
        case "QUEUE_CAPACITY": return "排队已满"
        case "POLICY_CHANGED": return "策略已变化"
        case "SERVICE_STOPPED": return "服务停止"
        case "RECOVERY_INTERRUPTED": return "重启恢复时中断"
        default: return value
        }
    }
}

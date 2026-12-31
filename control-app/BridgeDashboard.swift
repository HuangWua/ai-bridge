import SwiftUI

struct BridgeDashboard: View {
    @ObservedObject var store: BridgeStore
    let openSessions: () -> Void
    let openModels: () -> Void
    let openAccess: () -> Void
    let openService: () -> Void
    let openChanges: () -> Void
    @State private var opening: ConfigPreview?
    @State private var summary: PrivateChatSummary?
    @State private var owners: [String: String] = [:]
    @State private var showHistory = false
    @State private var stale = false
    @State private var statusUnknown = false
    @Environment(\.scenePhase) private var scenePhase

    private var runtime: RuntimeStatus? { store.snapshot?.service.runtime }
    private var ready: Bool { runtime?.ready == true && !statusUnknown }
    private var listening: Bool { ready && runtime?.members?.enabled == true }
    private var capacity: Int? { ready ? runtime?.members?.maxConcurrentUsers : nil }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Text("运行概览").font(.system(size: 26, weight: .bold)).foregroundStyle(AppPalette.navy)
                    Spacer()
                    if let summary {
                        Text((stale ? "上次成功  " : "更新于  ") + BridgeDateTimeFormat.localShort(summary.fetchedAt))
                            .foregroundStyle(AppPalette.slate).font(.caption.monospacedDigit())
                    }
                }
                serviceStrip
                if let members = runtime?.members, members.total == 0 || (listening && members.total == 1 && firstReply != nil) {
                    firstChatGuide
                } else if ready, runtime?.members?.enabled == false {
                    InlineNotice(icon: "bubble.left.and.bubble.right", text: "私聊已关闭。点「管理服务」开启「接收私聊消息」，再到「变更与回滚」确认应用。", tone: .blue)
                }
                if stale {
                    InlineNotice(icon: "exclamationmark.triangle", text: "无法核实当前范围的统计。请同步配置，检查机器人归属和本地数据。", tone: .warning)
                } else if let summary {
                    figures(summary)
                    conversations(summary)
                        .task(id: summary.sessions.filter { $0.tasks.unfinished > 0 }.map(\.ownerRef).sorted()) {
                            owners = [:]
                            guard summary.tasks.unfinished > 0 else { return }
                            let names = try? await store.readConsole("privateChatOwners", as: [String: String].self)
                            if !Task.isCancelled { owners = names ?? [:] }
                        }
                } else if store.snapshot != nil {
                    ProgressView("正在汇总当前范围…").controlSize(.small)
                }
                HStack(spacing: 14) {
                    quickLink("Codex 与模型", detail: runtime?.defaultModel ?? "跟随 Codex", icon: "cpu", action: openModels)
                    quickLink("共享范围", detail: sourceSummary, icon: "square.stack.3d.up", action: openAccess)
                }
                CodexQuotaCard(store: store)
                DisclosureGroup("本机历史用量与对话统计", isExpanded: $showHistory) {
                    if showHistory { MemberMetricsCard(store: store).padding(.top, 10) }
                }.foregroundStyle(AppPalette.navy)
            }
            .consolePagePadding()
        }
        .task(id: store.snapshot?.digest) {
            summary = nil
            stale = false
            statusUnknown = false
            guard store.snapshot != nil else { return }
            var first = true
            while !Task.isCancelled {
                if first || (scenePhase == .active && !store.isBusy) {
                    if !first {
                        do { try await store.refreshReadyStatus(); statusUnknown = false }
                        catch { if !Task.isCancelled { statusUnknown = true } }
                    }
                    first = false
                    do {
                        let result = try await store.readConsole("privateChatSummary", as: PrivateChatSummary.self, page: 1, pageSize: 4)
                        try Task.checkCancellation()
                        summary = result
                        stale = false
                    } catch {
                        if !Task.isCancelled { stale = true }
                    }
                }
                do { try await Task.sleep(for: .seconds(12)) } catch { return }
            }
        }
    }

    private var firstReply: PrivateChatSummary.Reply? {
        guard !stale, let summary, summary.tasks.total == 1 else { return nil }
        return summary.sessions.first(where: { $0.tasks.total == 1 })?.recent.first
    }

    private var firstChatGuide: some View {
        let connected = ready && runtime?.wecomEnabled == true
        let step = !connected ? 1 : listening ? 3 : 2
        return SectionCard(title: "开始第一次私聊", subtitle: "第 \(step) 步，共 3 步　·　核对服务 → 开启私聊 → 试发消息") {
            HStack(alignment: .center, spacing: 16) {
                if !connected {
                    Text("请先核对企业微信连接和服务状态。服务就绪后，回到这里开启私聊。")
                    Spacer()
                    Button("检查服务", action: openService)
                } else if listening {
                    Text(firstReply?.firstChatGuidance ?? "在企业微信里单聊机器人，发送「你好」。以企微里收到回复为准。没有回复时，请检查机器人可见范围和会话记录。")
                    Spacer()
                    Button("查看会话", action: openSessions)
                } else if let reason = store.firstChatBlocker {
                    Text(reason)
                    Spacer()
                    if store.hasChanges || store.draftConflict {
                        Button("查看草稿", action: openChanges)
                    } else {
                        Button("查看设置", action: openService)
                    }
                } else {
                    Text("建议先在企微后台只允许自己联系机器人。基础问答无需共享本机工具、技能或目录。")
                    Spacer()
                    Button("开启私聊…") { Task { opening = await store.prepareFirstChat() } }
                        .buttonStyle(.borderedProminent).tint(AppPalette.blue)
                        .disabled(store.isBusy)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .foregroundStyle(AppPalette.navy)
        }
        .confirmationDialog("确认开启企微私聊？", isPresented: Binding(
            get: { opening != nil }, set: { if !$0 { opening = nil } }
        ), titleVisibility: .visible, presenting: opening) { proposal in
            Button("确认开启并检查服务") { Task { await store.confirmFirstChat(proposal) } }
            Button("取消", role: .cancel) {}
        } message: { proposal in
            Text("r\(proposal.currentRevision) → r\(proposal.nextRevision) 只开启「接收私聊消息」。所有能在企微联系机器人的人都能提问、发附件和生成文件。不会共享本机目录、技能或工具，也不会开启联网搜索。确认后服务会短暂重启并检查状态。")
        }
    }

    private var sourceSummary: String {
        let config = store.snapshot?.config
        return "已选技能 \(SharingKind.skills.selections(config).count) 项，工具 \(SharingKind.tools.selections(config).count) 项"
    }

    private var serviceStrip: some View {
        HStack(spacing: 18) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 7) {
                    Circle().fill(listening ? Color(hex: 0x58E5CC) : Color(hex: 0xF8C77C)).frame(width: 8, height: 8)
                    Text(listening ? "企微私聊已开启" : ready ? "私聊已关闭" : "暂未接收消息")
                        .font(.callout.weight(.medium))
                }
                Text(statusUnknown ? "服务状态待核实" : ready ? "服务运行正常" : (store.snapshot?.service.title ?? "正在连接服务"))
                    .font(.system(size: 23, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
                let limit = capacity.map { "    ·    最多同时处理 \($0) 人" } ?? ""
                Text("服务 v\(runtime?.runtimeVersion ?? "—")    ·    Codex  /  \(runtime?.defaultModel ?? "默认模型")\(limit)")
                    .font(.callout).lineLimit(2)
            }
            .foregroundStyle(.white)
            Spacer()
            Button(action: openService) {
                Label("管理服务", systemImage: "gearshape")
                    .font(.callout.weight(.medium)).padding(.horizontal, 13).padding(.vertical, 9)
                    .background(.white.opacity(0.16), in: Capsule()).foregroundStyle(.white)
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(22)
        .background {
            ZStack {
                LinearGradient(colors: [Color(hex: 0x17365B), Color(hex: 0x2450A4)], startPoint: .leading, endPoint: .trailing)
                BridgeSpans().stroke(.white.opacity(0.12), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                    .accessibilityHidden(true)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func quickLink(_ title: String, detail: String, icon: String, action: @escaping () -> Void) -> some View {
        FullWidthActionRow(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon).font(.title2).foregroundStyle(AppPalette.blue)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).fontWeight(.medium).foregroundStyle(AppPalette.navy)
                    Text(detail).font(.caption).lineLimit(1).truncationMode(.middle).foregroundStyle(AppPalette.slate)
                }
                Spacer()
                Image(systemName: "chevron.right").foregroundStyle(.secondary)
            }.padding(14)
        }.background(.white, in: RoundedRectangle(cornerRadius: 12))
    }

    private func figures(_ data: PrivateChatSummary) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { metricCards(data) }.frame(minWidth: 800)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 2), spacing: 12) {
                metricCards(data)
            }
        }
    }

    @ViewBuilder private func metricCards(_ data: PrivateChatSummary) -> some View {
        Group {
            MetricCard(label: "私聊人数", value: String(data.totalUsers), detail: "\(data.totalSessions) 个会话", icon: "person.2", tint: AppPalette.blue)
            MetricCard(label: "累计对话", value: String(data.tasks.total), detail: "已生成答复 \(data.tasks.succeeded) 次", icon: "bubble.left.and.bubble.right", tint: AppPalette.teal)
            MetricCard(label: "平均处理时长", value: data.tasks.averageSeconds.map { $0.formatted(.number.precision(.fractionLength(0...1))) + " 秒" } ?? "—",
                       detail: "含追问，不含排队", icon: "timer", tint: AppPalette.purple)
            MetricCard(label: "需关注", value: String(data.tasks.needsAttention + data.tasks.failed), detail: "失败 \(data.tasks.failed) · 待核对 \(data.tasks.needsAttention)",
                       icon: "flag", tint: AppPalette.amber)
        }
    }

    private func conversations(_ data: PrivateChatSummary) -> some View {
        VStack(spacing: 13) {
            HStack {
                Text("进行中的对话").font(.headline).foregroundStyle(AppPalette.navy)
                StatusBadge(text: "回复中 \(data.tasks.active)" + (capacity.map { "/\($0)" } ?? ""), tone: .blue)
                StatusBadge(text: "排队 \(data.tasks.queued)", tone: .blue)
                StatusBadge(text: "等补充 \(data.tasks.waiting)", tone: .neutral)
                Spacer()
                Button("全部会话", action: openSessions).buttonStyle(.link)
            }
            let rows = data.sessions.filter { $0.tasks.unfinished > 0 }
            if rows.isEmpty {
                Divider()
                Label(data.tasks.total == 0 ? "暂无私聊对话" : "当前没有进行中的对话", systemImage: "tray")
                    .foregroundStyle(AppPalette.slate).padding(.vertical, 9)
            }
            ForEach(rows) { row in
                Divider()
                HStack(spacing: 10) {
                    Image(systemName: row.tasks.active > 0 ? "waveform" : row.tasks.queued > 0 ? "clock" : "ellipsis.bubble").frame(width: 20)
                        .foregroundStyle(row.tasks.active > 0 ? AppPalette.teal : AppPalette.slate)
                    Text(verbatim: row.ownerTitle(owners)).fontWeight(.medium)
                        .lineLimit(1).help(row.ownerTitle(owners))
                    Text(row.sessionLabel(owners)).foregroundStyle(AppPalette.slate).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Text(row.lastActivityAt.map { BridgeDateTimeFormat.localShort($0) } ?? "—")
                        .foregroundStyle(AppPalette.slate).monospacedDigit()
                    StatusBadge(text: row.statusLabel, tone: StatusBadge.taskTone(row.latestStatus))
                }
            }
            if data.tasks.unfinished > rows.reduce(0, { $0 + $1.tasks.unfinished }) {
                Text("仅显示前 \(rows.count) 个会话").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(18).background(.white, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(AppPalette.line))
    }
}

/// A compact vector echo of the two arches of the app icon.
private struct BridgeSpans: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for i in 0..<10 {
            let w = rect.width, h = rect.height, d = CGFloat(i) * 6
            path.move(to: CGPoint(x: w * 0.35 + d, y: h + 8))
            path.addCurve(to: CGPoint(x: w * 0.61 + d, y: h + 8),
                          control1: CGPoint(x: w * 0.45 + d, y: h * 0.16), control2: CGPoint(x: w * 0.53 + d, y: h * 0.16))
            path.addCurve(to: CGPoint(x: w * 1.06 + d, y: h + 8),
                          control1: CGPoint(x: w * 0.71 + d, y: -h * 0.28), control2: CGPoint(x: w * 0.81 + d, y: -h * 0.46))
        }
        return path
    }
}

struct EngineIdentityCard: View {
    @ObservedObject var store: BridgeStore
    private struct Choice: Identifiable {
        let version: String
        let digest: String
        let restore: Bool
        var id: String { digest }
        var title: String { (restore ? "恢复至 " : "更新至 ") + version }
    }
    @State private var choice: Choice?

    var body: some View {
        let runtime = store.snapshot?.service.runtime
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 16) {
                Image(systemName: "cpu.fill").font(.title).foregroundStyle(AppPalette.blue)
                    .frame(width: 44, height: 44).background(AppPalette.blueSoft, in: RoundedRectangle(cornerRadius: 12))
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 10) {
                        Text("Codex CLI").font(.title3.weight(.semibold))
                        if let version = runtime?.codexRuntime?.actualCliVersion {
                            Text(version).font(.title3.monospacedDigit()).textSelection(.enabled)
                        }
                        StatusBadge(text: runtime?.ready == true ? "服务就绪" : "未就绪",
                                    tone: runtime?.ready == true ? .success : .neutral)
                    }
                    Text("更新和回退前会验证模型、共享权限和会话续接。").font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                if store.cliUpdatesAvailable {
                    if let version = store.rollbackVersion, let digest = store.rollbackDigest {
                        Button("回退", systemImage: "arrow.uturn.backward") {
                            choice = Choice(version: version, digest: digest, restore: true)
                        }
                        .buttonStyle(.bordered)
                        .help(store.hasChanges ? "请先应用或撤销草稿" : "恢复至 \(version)，无需下载")
                        .disabled(store.isBusy || store.checkingCli || store.hasChanges || store.runtimeWorkerBusy || runtime?.ready != true)
                    }
                    if store.checkingCli {
                        ProgressView().controlSize(.small)
                        Text("正在检查…").foregroundStyle(.secondary)
                    } else {
                        Button("检查更新", systemImage: "arrow.clockwise") { Task { await store.checkCliUpdate() } }
                            .buttonStyle(.bordered).disabled(store.isBusy || store.runtimeWorkerBusy || runtime?.ready != true)
                            .help("检查 Codex CLI 官方稳定版")
                    }
                }
            }
            if store.cliUpdatesAvailable {
                if let preview = store.cliUpdatePreview {
                    Divider()
                    updateActions(preview)
                } else if let operation = store.codexRuntimeOperation {
                    Divider()
                    HStack(spacing: 10) {
                        if let error = store.runtimePollingError {
                            Text(error).foregroundStyle(AppPalette.amber)
                            Spacer()
                            Button("同步状态") { Task { await store.refresh() } }
                        } else {
                            if !operation.isComplete { ProgressView().controlSize(.small) }
                            Text(operation.cliMessage)
                                .foregroundStyle(operation.isComplete && operation.state != "SUCCEEDED" ? AppPalette.amber : AppPalette.slate)
                        }
                    }
                }
            }
        }
        .padding(18).background(.white, in: RoundedRectangle(cornerRadius: 14))
        .alert((choice?.title ?? "切换 CLI") + "？", isPresented: Binding(
            get: { choice != nil }, set: { if !$0 { choice = nil } }
        ), presenting: choice) { item in
            Button(item.restore ? "恢复上一版" : "下载并更新") {
                Task { await store.installCliUpdate(restore: item.restore, confirmedDigest: item.digest) }
            }
            Button("取消", role: .cancel) {}
        } message: { _ in
            Text("会连接已启用的共享来源，用独立测试会话验证能否继续对话。不会读取用户聊天或调用模型。验证通过且机器人空闲后才会切换。")
        }
    }

    @ViewBuilder private func updateActions(_ preview: CliUpdatePreview) -> some View {
        HStack(spacing: 12) {
            if let version = preview.latestVersion, let bytes = preview.downloadBytes, preview.updateDigest != nil {
                Text("可更新至 \(version) · \(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))")
                    .fontWeight(.medium).foregroundStyle(AppPalette.navy)
            } else if preview.reason != nil {
                Text(preview.reason == "CLI_NETWORK" ? "暂时连不上 GitHub，请稍后重试。" : "未找到适用的官方稳定版。")
                    .foregroundStyle(AppPalette.amber)
            } else {
                Label("当前已是最新版本", systemImage: "checkmark.circle").foregroundStyle(AppPalette.slate)
            }
            Spacer()
            if let version = preview.latestVersion, let digest = preview.updateDigest {
                Button("下载并更新") { choice = Choice(version: version, digest: digest, restore: false) }
                    .buttonStyle(.borderedProminent)
            }
        }
        .disabled(store.isBusy || store.hasChanges || store.runtimeWorkerBusy || store.snapshot?.service.runtime.ready != true)
        if store.hasChanges && (preview.updateDigest != nil || preview.rollbackDigest != nil) {
            Text("请先应用或撤销当前草稿，再切换 CLI。").font(.caption).foregroundStyle(AppPalette.slate)
        }
    }
}

struct BridgeAboutView: View {
    var body: some View {
        VStack(spacing: 14) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 108, height: 108)
            Text("AI Bridge").font(.largeTitle.bold())
            Text("版本 " + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "开发版"))
            Text("企业微信 AI 助手管理平台").foregroundStyle(.secondary)
            #if BRIDGE_PREVIEW
            Text("离线预览采用合成数据，所有改动仅在当前窗口有效。").foregroundStyle(AppPalette.amber)
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

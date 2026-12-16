import SwiftUI

struct SessionContextsView: View {
    @ObservedObject var store: BridgeStore
    @State private var expandedThreadHistories: Set<String> = []
    @State private var expandedWorkspaceHistories: Set<String> = []

    @State private var panel = Panel.sessions
    @State private var filter = ChatFilter.all
    @State private var summary: PrivateChatSummary?
    @State private var owners: [String: String] = [:]
    @State private var loadedRevision: Int?
    @State private var page = 1
    @State private var refresh = 0
    @State private var loading = false
    @State private var failure: String?

    private enum Panel: String, CaseIterable {
        case sessions = "私聊会话", files = "文件与保留期", history = "旧版历史"
    }

    private enum ChatFilter: String, CaseIterable {
        case all = "全部", active = "回复中", queued = "排队中", waiting = "等补充", attention = "待核对", failed = "有失败记录", expired = "有到期文件"

        func matches(_ row: PrivateChatSummary.Row) -> Bool {
            switch self {
            case .all: return true
            case .active: return row.tasks.active > 0
            case .queued: return row.tasks.queued > 0
            case .waiting: return row.tasks.waiting > 0
            case .attention: return row.tasks.needsAttention > 0 || row.recent.contains { $0.delivery == "UNCERTAIN" }
            case .failed: return row.tasks.failed > 0
            case .expired: return (row.attachments.expired ?? 0) > 0 || (row.artifacts.expired ?? 0) > 0
            }
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    PageHeader(title: "会话与存储", subtitle: "查看当前共享范围内的会话、回复状态和文件")
                    Spacer()
                    Button {
                        if panel == .history { Task { await store.refresh() } }
                        else { refresh += 1 }
                    } label: {
                        Label("刷新", systemImage: "arrow.clockwise")
                    }
                    .disabled(loading || store.isBusy)
                }
                Picker("查看", selection: $panel) {
                    ForEach(Panel.allCases, id: \.self) { item in Text(item.rawValue).tag(item) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 412)

                if panel == .history {
                    history
                } else {
                    if let failure {
                        InlineNotice(icon: "exclamationmark.triangle", text: failure, tone: .warning)
                    } else if let summary, summary.page == page, loadedRevision == store.revision {
                        HStack {
                            StatusBadge(text: summary.enabled ? "已开启私聊" : "已暂停接收",
                                        tone: summary.enabled ? .success : .neutral)
                            Spacer()
                            Text("更新于 \(ContextFormat.dateTime(summary.fetchedAt))")
                                .font(.caption.monospacedDigit()).foregroundStyle(AppPalette.slate)
                        }
                        if panel == .sessions {
                            chatList(summary)
                                .task(id: summary.fetchedAt) {
                                    owners = [:]
                                    guard !summary.sessions.isEmpty else { return }
                                    let names = try? await store.readConsole("privateChatOwners", as: [String: String].self)
                                    if !Task.isCancelled { owners = names ?? [:] }
                                }
                        } else { storage(summary) }
                    } else if loading {
                        ProgressView("正在读取私聊统计…").controlSize(.small)
                    } else {
                        InlineNotice(icon: "info.circle", text: "请先同步本机配置，再读取私聊统计。", tone: .neutral)
                    }
                    if panel == .files && store.snapshot != nil { retention }
                }
            }
            .consolePagePadding()
        }
        .id(page)
        .task(id: "\(store.revision)-\(page)-\(refresh)-\(panel == .history)") { await readSummary() }
    }

    private func readSummary() async {
        loading = false
        failure = nil
        guard panel != .history, store.snapshot != nil else { summary = nil; return }
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        do {
            let next = try await store.readConsole("privateChatSummary", as: PrivateChatSummary.self, page: page, pageSize: 12)
            guard !Task.isCancelled else { return }
            if page > 1 && next.sessions.isEmpty {
                page = 1
                return
            }
            loadedRevision = store.revision
            summary = next
        } catch {
            guard !Task.isCancelled else { return }
            summary = nil
            if case ControlClientError.operationFailed(let message) = error {
                failure = message
            } else {
                failure = "无法读取私聊统计，请同步配置后刷新。"
            }
        }
    }

    private func chatList(_ data: PrivateChatSummary) -> some View {
        let visible = data.sessions.filter(filter.matches)
        return VStack(alignment: .leading, spacing: 16) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 3), spacing: 12) {
                ContextMetric(label: "私聊会话", value: data.totalSessions, detail: "\(data.totalUsers) 位提问人", tint: AppPalette.blue)
                ContextMetric(label: "正在回复", value: data.tasks.active, detail: "排队 \(data.tasks.queued) · 等补充 \(data.tasks.waiting)", tint: AppPalette.teal)
                ContextMetric(label: "累计对话", value: data.tasks.total, detail: "失败 \(data.tasks.failed) · 待核对 \(data.tasks.needsAttention)", tint: AppPalette.purple)
            }
            SectionCard(title: "会话列表", subtitle: "姓名取自企微最近的单聊，未匹配时显示成员编号。展开可查看最近五次对话状态。") {
                if data.totalSessions == 0 {
                    InlineNotice(icon: "bubble.left.and.bubble.right", text: "当前范围暂无私聊会话。", tone: .neutral)
                } else {
                    HStack {
                        Picker("本页筛选", selection: $filter) {
                            ForEach(ChatFilter.allCases, id: \.self) { option in Text(option.rawValue).tag(option) }
                        }
                        .fixedSize()
                        Spacer()
                        pagination(data)
                    }
                    if visible.isEmpty {
                        Text("本页没有符合条件的会话。").foregroundStyle(AppPalette.slate)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(visible) { item in
                                Divider()
                                chatRow(item)
                            }
                        }
                    }
                    if visible.count > 5 && data.totalSessions > data.pageSize {
                        pagination(data).frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
            }
        }
    }

    private func pagination(_ data: PrivateChatSummary) -> some View {
        let pages = max(1, (data.totalSessions + data.pageSize - 1) / max(1, data.pageSize))
        return HStack(spacing: 10) {
            Button("上一页") { page -= 1 }
                .disabled(loading || page <= 1)
            Text("第 \(page) / \(pages) 页").font(.caption.monospacedDigit()).foregroundStyle(AppPalette.slate)
            Button("下一页") { page += 1 }
                .disabled(loading || page >= pages)
        }
    }

    private func chatRow(_ row: PrivateChatSummary.Row) -> some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 8) {
                Text("已生成答复 \(row.tasks.succeeded) · 失败 \(row.tasks.failed) · 取消 \(row.tasks.cancelled) · 待核对 \(row.tasks.needsAttention)")
                    .font(.caption).foregroundStyle(AppPalette.slate)
                ForEach(row.recent) { reply in
                    ConversationReceiptRow(reply: reply)
                }
                fileFigures(row.attachments, row.artifacts)
            }.padding(.top, 8)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: row.ownerTitle(owners)).font(.callout.weight(.medium))
                        .lineLimit(1).help(row.ownerTitle(owners))
                    Text(row.sessionLabel(owners)).font(.caption.monospaced()).foregroundStyle(AppPalette.slate)
                        .lineLimit(1).truncationMode(.middle)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 4) {
                    Text("\(row.tasks.total) 次对话 · \(row.attachments.count + row.artifacts.count) 个文件")
                    Text(row.lastActivityAt.map(ContextFormat.dateTime) ?? "时间未知").foregroundStyle(AppPalette.slate)
                }.font(.caption.monospacedDigit())
                StatusBadge(text: row.statusLabel, tone: StatusBadge.taskTone(row.latestStatus))
                    .frame(minWidth: 70, alignment: .trailing)
            }
        }
        .padding(.vertical, 4)
    }

    private func storage(_ data: PrivateChatSummary) -> some View {
        SectionCard(title: "文件统计", subtitle: "按当前范围全部会话的登记大小统计，包含尚未清理的到期文件。", accent: AppPalette.teal) {
            fileFigures(data.attachments, data.artifacts)
            Text("附件按上传时登记的期限计算，生成文件按创建时间和已生效的保留期计算。正在使用或投递的文件可能延后清理。")
                .font(.caption).foregroundStyle(AppPalette.slate).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func fileFigures(_ attachments: PrivateChatSummary.Files, _ artifacts: PrivateChatSummary.Files) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 210), spacing: 10)], spacing: 10) {
            fileFigure("上传附件", symbol: "paperclip", files: attachments)
            fileFigure("生成文件", symbol: "doc.text", files: artifacts)
        }
    }

    private func fileFigure(_ label: String, symbol: String, files: PrivateChatSummary.Files) -> some View {
        let size = files.bytes.map { $0 == 0 ? "0 B" : ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) }
        return VStack(alignment: .leading, spacing: 6) {
            Label(label, systemImage: symbol).font(.caption).foregroundStyle(AppPalette.slate)
            Text("\(files.count) 个 · \(size ?? "大小未知")").font(.headline.monospacedDigit()).foregroundStyle(AppPalette.navy)
            if let expired = files.expired {
                Text("已到期 \(expired) 个").foregroundStyle(expired > 0 ? AppPalette.amber : AppPalette.slate)
                if let next = files.nextExpiryAt {
                    Text("下次到期 \(ContextFormat.dateTime(next))")
                } else {
                    Text(files.count == expired ? "暂无待到期文件" : "下次到期时间未知")
                }
            } else {
                Text("到期情况未知")
            }
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(AppPalette.slate)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 10))
    }

    private var retention: some View {
        SectionCard(title: "文件保留期", subtitle: "所有会话共用。这里只预览草稿，确认变更请前往「系统设置 → 变更与回滚」。") {
            retentionRow("上传附件", key: "attachmentDays", fallback: 7, range: 1...365)
            retentionRow("生成文件", key: "artifactDays", fallback: 14, range: store.artifactRetentionRange)
            Text("上传附件和生成文件分别设置保留天数。仍在使用或等待交付的文件可能延后清理。")
                .font(.caption).foregroundStyle(AppPalette.slate)
        }
    }

    private func retentionRow(_ title: String, key: String, fallback: Int, range: ClosedRange<Int>) -> some View {
        let path = ["retention", key]
        let applied = store.snapshot?.config.value(at: path)?.intValue ?? fallback
        let days = Binding(get: { store.intValue(path, fallback: fallback) }, set: { store.setInt(path, value: $0) })
        let proposed = days.wrappedValue
        return VStack(alignment: .leading, spacing: 8) {
            ConsoleStepper(title, value: days, in: range, editingUnit: "天") {
                HStack {
                    Text(title).fontWeight(.medium)
                    Spacer()
                    if proposed != applied {
                        Text("已生效 \(applied) 天 → 草稿").font(.caption).foregroundStyle(AppPalette.slate)
                    }
                    Text("\(proposed) 天").fontWeight(.semibold).monospacedDigit()
                }
            }
            if proposed != applied {
                let impact = key == "attachmentDays"
                    ? "新上传附件按草稿期限到期，已上传附件的登记期限保持不变。"
                    : "已有生成文件也将按新的保留期重新计算。"
                InlineNotice(icon: "clock", text: impact + (proposed < applied
                    ? "应用后可能清理已到期文件，回滚设置无法恢复已清理文件。"
                    : "延长保留期不会恢复已清理的文件。"), tone: proposed < applied ? .warning : .blue)
            }
        }
    }

    @ViewBuilder private var history: some View {
        InlineNotice(icon: "clock.arrow.circlepath", text: "旧版项目会话与工作区仅供本机核对，无法从企微恢复。", tone: .neutral)
        if store.sessionContexts.isEmpty {
            Text("暂无旧版项目会话。").foregroundStyle(AppPalette.slate)
        } else if let session = store.selectedSessionContext {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 16) {
                    sessionList.frame(width: 350)
                    sessionDetail(session).frame(minWidth: 460, maxWidth: .infinity)
                }
                VStack(alignment: .leading, spacing: 16) {
                    sessionList
                    sessionDetail(session)
                }
            }
        } else {
            sessionList.frame(maxWidth: 520)
        }
    }

    private var sessionList: some View {
        SectionCard(
            title: "旧版项目会话",
            subtitle: "按最近活动排序；点击整行查看关联状态",
            accent: AppPalette.blue
        ) {
            VStack(spacing: 10) {
                ForEach(store.sessionContexts) { session in
                    SessionContextRow(
                        session: session,
                        isSelected: store.selectedSessionContextId == session.id
                    ) {
                        store.selectedSessionContextId = session.id
                    }
                }
            }
        }
    }

    private func sessionDetail(_ session: SessionContextSummary) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            identityCard(session)
            threadCard(session)
            if session.currentWorkspace != nil || !session.workspaceHistory.isEmpty {
                workspaceCard(session)
            }
            activityCard(session)
        }
        .frame(maxWidth: .infinity)
    }

    private func identityCard(_ session: SessionContextSummary) -> some View {
        SectionCard(
            title: session.projectDisplayName,
            subtitle: "\(session.projectAlias) · \(session.sessionAlias == "default" ? "默认会话" : "独立会话")",
            accent: session.isCurrentSelection ? AppPalette.teal : AppPalette.blue
        ) {
            HStack(spacing: 8) {
                if session.isCurrentSelection { StatusBadge(text: "旧版选择", tone: .neutral) }
                if session.lifecycleState == "ARCHIVING" { StatusBadge(text: "归档待核对", tone: .warning) }
                if session.lifecycleState == "ARCHIVED" { StatusBadge(text: "已归档", tone: .neutral) }
                if session.selectionConflict == true { StatusBadge(text: "选择待核对", tone: .warning) }
                StatusBadge(text: session.tasks.active > 0 ? "有进行中的对话" : "当前空闲", tone: session.tasks.active > 0 ? .blue : .neutral)
                if session.tasks.needsAttention > 0 {
                    StatusBadge(text: "\(session.tasks.needsAttention) 项待处理", tone: .warning)
                }
                Spacer()
                Text(ContextFormat.dateTime(session.updatedAt))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(AppPalette.slate)
            }

            ContextKeyValue(label: "Bridge 会话", value: session.id, monospaced: true)
            ContextKeyValue(label: "生命周期", value: session.lifecycleState ?? "ACTIVE")
            if let archivedAt = session.archivedAt {
                ContextKeyValue(label: "归档时间", value: ContextFormat.dateTime(archivedAt))
            }
            if let errorKind = session.archiveErrorKind {
                ContextKeyValue(label: "归档待核对", value: errorKind)
            }
            if session.lifecycleState == "ARCHIVING", let operationId = session.archiveOperationId {
                ContextKeyValue(label: "归档操作号", value: operationId, monospaced: true)
            }
            if let blockers = session.archiveBlockers, !blockers.isEmpty {
                ContextKeyValue(label: "归档阻断", value: blockers.joined(separator: "、"))
            }
            ContextKeyValue(label: "用户 / 企微通道", value: "\(ContextFormat.shortRef(session.senderRef)) / \(ContextFormat.shortRef(session.channelRef))", monospaced: true)
            if let source = session.selectionSource {
                ContextKeyValue(label: "选择来源", value: ContextFormat.selectionSource(source))
            }
            if session.selectionConflict == true {
                InlineNotice(
                    icon: "exclamationmark.triangle.fill",
                    text: "旧版选择与当前会话记录冲突。仅能继续本人可恢复的私聊会话。",
                    tone: .warning
                )
            }
            ContextKeyValue(
                label: "历史模型 / 推理",
                value: "\(session.selectedModel ?? "继承 Codex") / \(session.selectedReasoningEffort ?? "继承默认")"
            )
            ContextKeyValue(
                label: "指定 Skill",
                value: session.selectedSkill.map { skill in
                    session.selectedSkillPluginId.map { "\($0)::\(skill)" } ?? skill
                } ?? "未指定"
            )
        }
    }

    private func threadCard(_ session: SessionContextSummary) -> some View {
        let historicalOnly = session.currentThread == nil
        let visibleThread = session.currentThread ?? session.threadHistory.first
        return SectionCard(
            title: "Codex 上下文链",
            subtitle: "Thread 保留对话历史；订阅状态只表示当前运行占用",
            accent: AppPalette.purple
        ) {
            if let thread = visibleThread {
                HStack(spacing: 8) {
                    StatusBadge(text: historicalOnly ? "历史第 \(thread.generation) 代" : "第 \(thread.generation) 代", tone: .purple)
                    StatusBadge(text: ContextFormat.threadState(thread.state), tone: ContextFormat.threadTone(thread.state))
                    StatusBadge(text: ContextFormat.subscriptionState(thread.subscriptionState), tone: ContextFormat.subscriptionTone(thread.subscriptionState))
                    Spacer()
                    Text("最近使用 \(ContextFormat.dateTime(thread.lastUsedAt))")
                        .font(.caption2)
                        .foregroundStyle(AppPalette.slate)
                }
                ContextKeyValue(label: historicalOnly ? "历史 Codex Thread" : "Codex Thread", value: thread.threadId, monospaced: true)

                let older = session.threadHistory.filter { $0.id != thread.id }
                if !older.isEmpty {
                    let isHistoryExpanded = expandedThreadHistories.contains(session.id)
                    FullWidthActionRow {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            if isHistoryExpanded {
                                expandedThreadHistories.remove(session.id)
                            } else {
                                expandedThreadHistories.insert(session.id)
                            }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(AppPalette.slate)
                                .rotationEffect(.degrees(isHistoryExpanded ? 90 : 0))
                            Text("历史 Thread（\(older.count)）")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(AppPalette.navy)
                            Spacer()
                            Text(isHistoryExpanded ? "收起" : "展开")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(AppPalette.blue)
                        }
                        .padding(.horizontal, 8)
                    }
                    .accessibilityLabel("\(isHistoryExpanded ? "收起" : "展开")历史 Thread")
                    .accessibilityValue("\(older.count) 项，\(isHistoryExpanded ? "已展开" : "已折叠")")

                    if isHistoryExpanded {
                        VStack(spacing: 0) {
                            ForEach(older) { item in
                                HStack(alignment: .top, spacing: 10) {
                                    Text("G\(item.generation)")
                                        .font(.caption.monospaced().weight(.semibold))
                                        .foregroundStyle(AppPalette.purple)
                                        .frame(width: 34, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(item.threadId).font(.caption.monospaced()).textSelection(.enabled)
                                        Text("\(ContextFormat.threadState(item.state)) · \(item.supersedeReason ?? "无替代原因") · \(ContextFormat.dateTime(item.lastUsedAt))")
                                            .font(.caption2).foregroundStyle(AppPalette.slate)
                                    }
                                    Spacer()
                                }
                                .padding(.vertical, 8)
                                Divider()
                            }
                        }
                        .padding(.top, 6)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
            } else {
                InlineNotice(
                    icon: "bubble.left.and.exclamationmark.bubble.right",
                    text: session.lifecycleState == "ARCHIVED"
                        ? "此归档会话没有保留 Codex Thread 历史。"
                        : "该会话暂无 Codex 上下文记录。",
                    tone: .neutral
                )
            }
        }
    }

    private func workspaceCard(_ session: SessionContextSummary) -> some View {
        SectionCard(
            title: "旧版工作区",
            subtitle: "仅供本机核对。私聊不会复用或修改旧工作区。",
            accent: AppPalette.amber
        ) {
            if let workspace = session.currentWorkspace {
                HStack(spacing: 8) {
                    StatusBadge(text: ContextFormat.workspaceState(workspace.state), tone: ContextFormat.workspaceTone(workspace.state))
                    StatusBadge(text: ContextFormat.dirtyState(workspace.dirtyState), tone: ContextFormat.dirtyTone(workspace.dirtyState))
                    if workspace.sourceDirtyAtCreate { StatusBadge(text: "源目录建立时有变更", tone: .warning) }
                    Spacer()
                }
                ContextKeyValue(label: "工作区编号", value: workspace.id, monospaced: true)
                ContextKeyValue(label: "基线提交", value: workspace.baseCommit, monospaced: true)
                ContextKeyValue(label: "最近记录", value: workspace.lastTaskId ?? "尚无", monospaced: true)
                ContextKeyValue(label: "最近补丁", value: workspace.lastPatchArtifactId ?? "尚无", monospaced: true)
            }

            let history = session.workspaceHistory.filter { $0.id != session.currentWorkspace?.id }
            if !history.isEmpty {
                let isHistoryExpanded = expandedWorkspaceHistories.contains(session.id)
                FullWidthActionRow {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        if isHistoryExpanded {
                            expandedWorkspaceHistories.remove(session.id)
                        } else {
                            expandedWorkspaceHistories.insert(session.id)
                        }
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(AppPalette.slate)
                            .rotationEffect(.degrees(isHistoryExpanded ? 90 : 0))
                        Text("历史工作区（\(history.count)）")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(AppPalette.navy)
                        Spacer()
                        Text(isHistoryExpanded ? "收起" : "展开")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(AppPalette.blue)
                    }
                    .padding(.horizontal, 8)
                }
                .accessibilityLabel("\(isHistoryExpanded ? "收起" : "展开")历史工作区")
                .accessibilityValue("\(history.count) 项，\(isHistoryExpanded ? "已展开" : "已折叠")")

                if isHistoryExpanded {
                    VStack(spacing: 0) {
                        ForEach(history) { workspace in
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: "folder")
                                    .foregroundStyle(AppPalette.slate)
                                    .frame(width: 20)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(workspace.id).font(.caption.monospaced()).textSelection(.enabled)
                                    Text("\(ContextFormat.workspaceState(workspace.state)) · \(workspace.cleanupReason ?? "未关闭") · \(ContextFormat.dateTime(workspace.updatedAt))")
                                        .font(.caption2).foregroundStyle(AppPalette.slate)
                                }
                                Spacer()
                            }
                            .padding(.vertical, 8)
                            Divider()
                        }
                    }
                    .padding(.top, 6)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
    }

    private func activityCard(_ session: SessionContextSummary) -> some View {
        SectionCard(
            title: "历史活动与附件",
            subtitle: "保留旧版处理记录与附件统计",
            accent: AppPalette.teal
        ) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 138), spacing: 10)], spacing: 10) {
                ContextMetric(label: "历史记录", value: session.tasks.total, detail: "活动 \(session.tasks.active) · 排队 \(session.tasks.queued)", tint: AppPalette.blue)
                ContextMetric(
                    label: "保留附件",
                    value: session.attachments.available,
                    detail: "仅供历史查看",
                    tint: AppPalette.teal
                )
                ContextMetric(label: "已用附件", value: session.attachments.referenced, detail: "仅保留引用关系", tint: AppPalette.purple)
                ContextMetric(label: "异常登记", value: session.attachments.failedReceipts, detail: "过期文件 \(session.attachments.expiredFiles) · 接收中 \(session.attachments.receiving)", tint: AppPalette.amber)
            }

            if let taskId = session.tasks.latestTaskId {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Text("最近记录").font(.system(size: 12, weight: .semibold)).foregroundStyle(AppPalette.navy)
                        if let status = session.tasks.latestStatus {
                            StatusBadge(text: ContextFormat.taskState(status), tone: StatusBadge.taskTone(status))
                        }
                        Spacer()
                        Text(session.tasks.latestAt.map(ContextFormat.dateTime) ?? "")
                            .font(.caption2.monospacedDigit()).foregroundStyle(AppPalette.slate)
                    }
                    Text(taskId).font(.caption.monospaced()).foregroundStyle(AppPalette.navy).textSelection(.enabled)
                }
                .padding(12)
                .background(AppPalette.rowSurface)
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(AppPalette.line))
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }

            InlineNotice(
                icon: "paperclip.circle",
                text: "本机只保留历史记录。私聊不能继续使用这些附件。",
                tone: .success
            )
        }
    }

}

private struct SessionContextRow: View {
    let session: SessionContextSummary
    let isSelected: Bool
    let action: () -> Void
    @State private var isHovering = false

    private var background: Color {
        isSelected ? AppPalette.blueSoft : isHovering ? AppPalette.rowHover : AppPalette.rowSurface
    }

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: session.currentWorkspace == nil ? "bubble.left.and.bubble.right" : "folder.fill.badge.person.crop")
                        .foregroundStyle(session.currentWorkspace == nil ? AppPalette.blue : AppPalette.amber)
                        .frame(width: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(session.projectDisplayName)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AppPalette.navy)
                        Text(session.sessionAlias == "default" ? "默认会话" : session.sessionAlias)
                            .font(.caption2.monospaced())
                            .foregroundStyle(AppPalette.slate)
                    }
                    Spacer(minLength: 8)
                    if session.isCurrentSelection { StatusBadge(text: "旧版选择", tone: .neutral) }
                    if session.lifecycleState == "ARCHIVING" { StatusBadge(text: "归档中", tone: .warning) }
                    if session.lifecycleState == "ARCHIVED" { StatusBadge(text: "已归档", tone: .neutral) }
                }
                HStack(spacing: 6) {
                    StatusBadge(
                        text: session.currentThread.map { "Thread G\($0.generation)" }
                            ?? session.threadHistory.first.map { "历史 Thread G\($0.generation)" }
                            ?? "未建立 Thread",
                        tone: session.currentThread == nil && session.threadHistory.isEmpty ? .neutral : .purple
                    )
                    if let workspace = session.currentWorkspace {
                        StatusBadge(text: ContextFormat.dirtyState(workspace.dirtyState), tone: ContextFormat.dirtyTone(workspace.dirtyState))
                    }
                    Spacer()
                }
                HStack {
                    Text("\(ContextFormat.shortRef(session.senderRef)) / \(ContextFormat.shortRef(session.channelRef))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(AppPalette.slate)
                    Spacer()
                    Text(ContextFormat.dateTime(session.updatedAt))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(AppPalette.slate)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 96, alignment: .leading)
            .background(background)
            .overlay {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .stroke(isSelected ? AppPalette.blue.opacity(0.65) : AppPalette.line, lineWidth: isSelected ? 1.5 : 1)
            }
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(AppPalette.blue)
                    .frame(width: 3, height: 48)
                    .padding(.leading, 1)
                    .opacity(isSelected ? 1 : 0)
            }
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.12)) { isHovering = hovering }
        }
        .accessibilityLabel("会话 \(session.projectDisplayName) \(session.id)")
        .accessibilityValue(isSelected ? "已选择" : "未选择")
        .accessibilityHint("查看此会话的 Codex 上下文、工作区和附件状态")
    }
}

private struct ContextKeyValue: View {
    let label: String
    let value: String
    var monospaced = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 14) {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(AppPalette.slate)
                .frame(width: 116, alignment: .leading)
            Text(value)
                .font(monospaced ? .system(.caption, design: .monospaced) : .system(size: 12))
                .foregroundStyle(AppPalette.navy)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 7)
        .overlay(alignment: .bottom) { Divider() }
    }
}

private struct ContextMetric: View {
    let label: String
    let value: Int
    let detail: String
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(AppPalette.slate)
            Text("\(value)")
                .font(.system(size: 21, weight: .bold, design: .rounded))
                .foregroundStyle(tint)
            Text(detail).font(.caption2).foregroundStyle(AppPalette.slate)
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 82, alignment: .leading)
        .background(tint.opacity(0.07))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(tint.opacity(0.18)))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }
}

private enum ContextFormat {
    static func selectionSource(_ source: String) -> String {
        switch source {
        case "LEGACY_MATCH": return "旧偏好与此平台会话匹配"
        case "LEGACY_SINGLE_SCOPE": return "旧偏好只有一个历史作用域"
        case "LEGACY_RECENT_SCOPE": return "旧偏好按最近会话分配，建议核对"
        case "LEGACY_FIRST_SCOPE": return "首个已认证平台会话认领旧偏好"
        case "SCOPE_RECENT": return "按此平台会话最近历史选择"
        case "DEFAULT": return "项目默认选择"
        case "EXPLICIT": return "用户明确选择"
        case "LEGACY_SENDER": return "旧版发送者级选择"
        case "ROLLBACK_CONFLICT": return "旧版回退写入冲突，等待重新选择"
        default: return source
        }
    }

    static func shortRef(_ value: String) -> String {
        String(value.prefix(8))
    }

    static func dateTime(_ value: String) -> String {
        BridgeDateTimeFormat.localShort(value)
    }

    static func threadState(_ state: String) -> String {
        switch state {
        case "CURRENT": return "当前上下文"
        case "SUPERSEDED": return "已被替代"
        case "BROKEN": return "恢复失败"
        case "ARCHIVED": return "已归档"
        default: return state
        }
    }

    static func threadTone(_ state: String) -> StatusBadge.Tone {
        switch state {
        case "CURRENT": return .success
        case "BROKEN": return .danger
        default: return .neutral
        }
    }

    static func subscriptionState(_ state: String) -> String {
        switch state {
        case "RELEASED": return "已释放运行占用"
        case "LOADED": return "已加载"
        case "RELEASE_PENDING": return "待释放"
        case "UNKNOWN": return "占用未知"
        default: return state
        }
    }

    static func subscriptionTone(_ state: String) -> StatusBadge.Tone {
        switch state {
        case "RELEASED": return .success
        case "LOADED": return .blue
        default: return .warning
        }
    }

    static func workspaceState(_ state: String) -> String {
        switch state {
        case "CREATING": return "正在创建"
        case "ACTIVE": return "可继续使用"
        case "REVIEWABLE": return "有可审阅变更"
        case "NEEDS_REVIEW": return "需要人工检查"
        case "CLEANING": return "正在清理"
        case "CLEANED": return "已清理"
        case "MISSING": return "本地已丢失"
        default: return state
        }
    }

    static func workspaceTone(_ state: String) -> StatusBadge.Tone {
        switch state {
        case "ACTIVE": return .success
        case "REVIEWABLE": return .warning
        case "NEEDS_REVIEW", "MISSING": return .danger
        case "CREATING", "CLEANING": return .blue
        default: return .neutral
        }
    }

    static func dirtyState(_ state: String) -> String {
        switch state {
        case "CLEAN": return "内容干净"
        case "CHANGED": return "有未清理变更"
        case "UNKNOWN": return "变更未知"
        default: return state
        }
    }

    static func dirtyTone(_ state: String) -> StatusBadge.Tone {
        switch state {
        case "CLEAN": return .success
        case "CHANGED": return .warning
        default: return .danger
        }
    }

    static func taskState(_ state: String) -> String {
        switch state {
        case "RECEIVED": return "已接收"
        case "QUEUED": return "排队中"
        case "PREPARING": return "准备中"
        case "RUNNING": return "执行中"
        case "WAITING_INPUT": return "等待补充"
        case "WAITING_APPROVAL": return "历史确认未完成"
        case "SUCCEEDED": return "已完成"
        case "FAILED": return "已失败"
        case "CANCEL_REQUESTED": return "正在停止"
        case "CANCELLED": return "已停止"
        case "NEEDS_RECONCILIATION": return "需要核对"
        default: return state
        }
    }

}
private struct ConversationReceiptRow: View {
    let reply: PrivateChatSummary.Reply

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                StatusBadge(text: PrivateChatSummary.Row.label(reply.status), tone: StatusBadge.taskTone(reply.status))
                if let received = reply.receivedMs {
                    Text("最近输入 \(stamp(received))")
                }
                if reply.revision > 0 {
                    Text("补充 \(reply.revision) 次")
                }
                Spacer()
                if let version = reply.cliVersion { Text("CLI \(version)").foregroundStyle(AppPalette.slate) }
            }
            if reply.status == "WAITING_INPUT", let expiry = reply.expiresMs {
                Text("追问 \(PrivateChatSummary.receiptLabel(reply.textReceipt)) · 自动接续至 \(stamp(expiry))")
            } else {
                Text("正文 \(PrivateChatSummary.receiptLabel(reply.textReceipt)) · 整体交付 \(PrivateChatSummary.receiptLabel(reply.delivery))")
            }
            ForEach(reply.files) { file in
                Divider()
                HStack {
                    Label("\(file.kind) · \(file.bytes) B", systemImage: "doc")
                    Spacer()
                    Text(PrivateChatSummary.receiptLabel(file.receipt ?? file.status))
                        .foregroundStyle(file.receipt == "ACKED" ? AppPalette.teal : AppPalette.navy)
                }
                let review = file.reviewed ? "已回读字节" : "无回读记录"
                Text("\(review) · \(file.attempts) 次发送尝试 · \(file.stageLabel)")
                if let elapsed = file.elapsedMs, let limit = file.waitMs {
                    Text("本阶段 \(elapsed) ms · 等待上限 \(limit) ms")
                }
                if file.canCollect {
                    Text(file.status == "UNCERTAIN" ? "请用户先核对聊天记录，确认缺少后再从原私聊领取。" : "可从原私聊指定领取。")
                        .foregroundStyle(AppPalette.slate)
                }
            }
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(AppPalette.navy)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 10))
    }

    private func stamp(_ milliseconds: Int) -> String {
        BridgeDateTimeFormat.localShort(Date(timeIntervalSince1970: Double(milliseconds) / 1_000))
    }
}

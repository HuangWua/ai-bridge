import SwiftUI

struct SharingList: View {
    private enum Target: Hashable { case start, source(String) }
    @ObservedObject var store: BridgeStore
    let catalog: SharingCatalog
    @Binding var state: SharingListState
    let locateDependency: (String) -> Void
    @State private var batch: SharingBatch?
    @State private var confirmation: SharingItem?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                    Color.clear.frame(height: 0).id(Target.start)
                    if catalog.groups.isEmpty { empty }
                    ForEach(catalog.groups) { group in
                        let folded = state.isFolded(group)
                        Section {
                            ForEach(folded ? [] : group.rows) { row in
                                choice(row, group: group)
                            }
                        } header: {
                            groupHeader(group, folded: folded) {
                                state.folded[group.id] = !folded
                                if !folded { align(proxy, to: Target.source(group.id)) }
                            }
                            .id(Target.source(group.id))
                        }
                    }
                }
            }
            .coordinateSpace(.named("sharingList"))
            .onAppear {
                if let saved = state.anchor.row, let group = catalog.groups.first(where: { $0.id == saved.source }) {
                    if !state.isFolded(group) && group.rows.contains(where: { $0.id == saved.id }) {
                        align(proxy, to: saved.id, anchor: saved.point)
                    } else {
                        align(proxy, to: Target.source(saved.source))
                    }
                }
            }
            .onChange(of: state.query) { _, _ in
                state.anchor.row = nil
                align(proxy, to: Target.start)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .sheet(item: $batch) { batch in SharingBatchSheet(store: store, batch: batch) }
        .alert(confirmation?.review == nil ? "重新确认共享" : "允许免询问调用只读工具？", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { item in
            Button("取消", role: .cancel) {}.keyboardShortcut(.defaultAction)
            if item.review != nil {
                Button("已核实只读，加入草稿") { store.confirmReviewedTool(item) }
            } else {
                Button("已核实，更新草稿") { store.chooseShared([item], enabled: true, reconfirm: true) }
            }
        } message: { item in
            let source = [item.key, item.pluginId].compactMap { $0 }.joined(separator: "\n")
            let impact = item.review != nil
                ? "请核实工具和账号只允许读取。应用后，所有私聊成员共用该账号的可读范围。"
                : "应用后，所有私聊成员都能使用此项。"
            Text("\(source)\n\(item.review ?? item.status)\n\(impact)")
        }
    }

    private func align(_ proxy: ScrollViewProxy, to id: some Hashable, anchor: UnitPoint = .top) {
        let query = state.query
        proxy.scrollTo(id, anchor: anchor)
        // A long jump first materializes the target section using estimated heights.
        // Align with the measured row on the next main-actor turn.
        Task { @MainActor in
            await Task.yield()
            if state.query == query { proxy.scrollTo(id, anchor: anchor) }
        }
    }

    private var empty: some View {
        VStack(spacing: 10) {
            if store.inventoryIsCurrent && !state.query.source.isEmpty && !catalog.sources.contains(state.query.source) {
                Text("没有发现来源 \(state.query.source)").font(.headline).textSelection(.enabled)
                Text("请在本机 Codex 中确认该来源已启用，再刷新清单。")
                Button("清除筛选") { state.query = SharingQuery() }
            } else if state.query != SharingQuery() {
                if store.inventoryIsCurrent && state.query.filter == .dependency && catalog.counts[.all, default: 0] > 0 {
                    Text("当前筛选范围内未发现缺失依赖").font(.headline)
                    Text("这里按草稿检查，应用后可核对正式配置。").foregroundStyle(AppPalette.slate)
                } else {
                    Text("没有匹配的能力").font(.headline)
                }
                Button("清除筛选") { state.query = SharingQuery() }
            } else if store.inventoryIsCurrent {
                Text("这类清单暂时为空").font(.headline)
                Text("请检查本机 Codex 是否已启用来源，再刷新清单。点右上角「找不到或选不了？」查看扫描结果。")
                    .foregroundStyle(AppPalette.slate)
            } else {
                Text(store.inventoryRefreshing ? "正在刷新清单" : "请刷新清单后选择要共享的能力。")
            }
        }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(28)
    }

    private func groupHeader(_ group: SharingGroup, folded: Bool, toggle: @escaping () -> Void) -> some View {
        let added = group.targets(.add).count
        let removed = group.targets(.remove).count
        let renewed = group.targets(.renew).count
        let selected = "已选 \(group.selectedCount)/\(group.total)"
        let matches = group.rows.count == group.total ? "" : " · 匹配 \(group.rows.count)"
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Button(action: toggle) {
                    HStack(spacing: 7) {
                        Image(systemName: folded ? "chevron.right" : "chevron.down")
                            .font(.caption).frame(width: 14)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(group.id).fontWeight(.semibold).lineLimit(2).truncationMode(.middle)
                            if let plugin = group.plugin, plugin != group.id {
                                Text(plugin).font(.caption).lineLimit(1).truncationMode(.middle).foregroundStyle(AppPalette.slate)
                            }
                        }
                        Text(selected + matches).font(.callout).foregroundStyle(AppPalette.slate)
                            .monospacedDigit().fixedSize()
                    }.frame(maxWidth: .infinity, minHeight: 30, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(AppPalette.navy)
                .accessibilityLabel("\(folded ? "展开" : "收起") \(group.id) · \(selected)\(matches)")
                .help([group.id, group.plugin].compactMap { $0 }.joined(separator: " · "))
                if added > 0 {
                    CompactActionButton("添加 \(added) 项", systemImage: "plus") { propose(.add, group) }
                        .help("添加当前来源全部匹配且允许批量选择的项，包含屏幕外结果")
                        .accessibilityLabel("添加 \(group.id) 中符合条件的 \(added) 项到草稿")
                }
                if removed > 0 {
                    Menu {
                        if renewed > 0 {
                            Button("重新确认 \(renewed) 项…") { propose(.renew, group) }
                        }
                        Button("从草稿移除 \(removed) 项…", role: .destructive) { propose(.remove, group) }
                    } label: {
                        Image(systemName: "ellipsis").frame(width: 20, height: 20)
                    }.menuIndicator(.hidden).fixedSize()
                        .accessibilityLabel("\(group.id) 更多批量操作")
                }
            }
            if let failure = group.commonFailure {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle")
                    Text("\(group.total) 项不可用 · \(failure)").lineLimit(2).help(failure)
                    Spacer()
                    Button(folded ? "展开 \(group.rows.count) 项" : "收起明细", action: toggle)
                        .buttonStyle(.borderless).fixedSize()
                }.font(.callout).foregroundStyle(AppPalette.amber)
            }
        }
        .padding(.horizontal, 13).padding(.vertical, 5)
        .background(AppPalette.rowSurface)
        .overlay(alignment: .bottom) { Divider() }
    }

    private func propose(_ action: SharingBatch.Action, _ group: SharingGroup) {
        batch = SharingBatch(action, group: group, generation: store.sharingGeneration)
    }

    private func choice(_ row: SharingRow, group: SharingGroup) -> some View {
        let item = row.item
        let anchor = state.anchor
        let binding = Binding(get: { row.selected }, set: { enabled in
            if enabled && item.review != nil { confirmation = item }
            else { store.chooseShared([item], enabled: enabled) }
        })
        return SharingChoice(row: row, selected: binding, showPlugin: group.plugin == nil,
                             groupedFailure: group.commonFailure != nil, confirm: { confirmation = item },
                             locateDependency: locateDependency)
            .onGeometryChange(for: CGFloat?.self) { geometry in
                let frame = geometry.frame(in: .named("sharingList"))
                // Track just one row below the pinned header. Restore its relative offset, not an
                // absolute scroll distance based on estimated heights of unmaterialized groups.
                guard frame.minY <= 76, frame.maxY > 76 else { return nil }
                if #available(macOS 14, *), let viewport = geometry.bounds(of: .scrollView) {
                    return max(0, min(1, frame.minY / max(1, viewport.height - frame.height)))
                }
                return 0.18
            } action: { offset in
                if let offset { anchor.row = (row.id, row.item.source, UnitPoint(x: 0, y: offset)) }
            }
    }
}

struct SharingChoice: View {
    let row: SharingRow
    @Binding var selected: Bool
    let showPlugin: Bool
    let groupedFailure: Bool
    let confirm: () -> Void
    let locateDependency: (String) -> Void
    private enum Field { case toggle, name, info }
    @FocusState private var focus: Field?
    @State private var returnFocus = Field.name
    @State private var showingDetails = false

    private func showDetails(from field: Field) {
        returnFocus = field
        showingDetails = true
    }

    private var checkboxLabel: String {
        if row.selected { return "从草稿移除" }
        if !row.item.canSelect { return "不可用" }
        return row.needsReview ? "单独确认" : "加入草稿"
    }

    private var checkboxHint: String {
        if !row.selected && !row.item.canSelect { return row.item.status }
        if !row.selected && row.needsReview { return "空格打开只读确认，回车查看详情" }
        return "空格更改草稿，回车查看详情"
    }

    var body: some View {
        let item = row.item
        HStack(spacing: 8) {
            Toggle("共享 \(item.key)", isOn: $selected)
                .toggleStyle(.checkbox).labelsHidden().frame(width: 24)
                .disabled(!row.selected && !item.canSelect)
                .focused($focus, equals: .toggle)
                .onKeyPress(.return) { showDetails(from: .toggle); return .handled }
                .accessibilityLabel("\(checkboxLabel) \(item.key)")
                .accessibilityHint(checkboxHint)
            FullWidthActionRow(minHeight: 32) { showDetails(from: .name) } label: {
                HStack(spacing: 7) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.name).fontWeight(.medium).fixedSize(horizontal: false, vertical: true)
                        if showPlugin, let plugin = item.pluginId, plugin != item.source {
                            Text(plugin).font(.caption).foregroundStyle(AppPalette.slate)
                        }
                    }
                    if let change = row.change {
                        Text(change).font(.caption).foregroundStyle(AppPalette.blue).fixedSize()
                    }
                    Spacer(minLength: 0)
                    status.font(.callout).foregroundStyle(AppPalette.amber)
                }
            }
            .help("查看 \(item.key) 的来源和授权详情")
            .focused($focus, equals: .name)
            .onKeyPress(.return) { showDetails(from: .name); return .handled }
            .accessibilityLabel("查看 \(item.key) 详情")
            .accessibilityValue([row.change, row.warning ?? item.method].compactMap { $0 }.joined(separator: "，"))
            .accessibilityHint("打开详情，不改变选择")
            if let first = row.missing.first {
                if row.missing.count == 1 {
                    Button("定位依赖") { locateDependency(first) }
                        .controlSize(.small).fixedSize().accessibilityLabel("定位 \(item.key) 缺少的工具来源 \(first)")
                } else {
                    Menu("定位依赖") {
                        ForEach(row.missing, id: \.self) { source in
                            Button(source) { locateDependency(source) }
                        }
                    }.controlSize(.small).fixedSize().accessibilityLabel("选择 \(item.key) 缺少的工具来源")
                }
            }
            if row.needsReview || (row.stale && item.canSelect) {
                Button(row.needsReview ? "单独确认" : "重新确认", action: confirm)
                    .controlSize(.small).fixedSize()
                    .accessibilityLabel("确认 \(item.key) 的共享权限，仅更新草稿")
            }
            Button { showDetails(from: .info) } label: {
                if item.canSelect { Image(systemName: "info.circle") }
                else { Text("查看原因").font(.callout).fixedSize() }
            }
                .buttonStyle(.plain).foregroundStyle(item.canSelect ? AppPalette.slate : AppPalette.blue)
                .focused($focus, equals: .info)
                .accessibilityLabel("查看 \(item.key) 的来源和授权")
                .popover(isPresented: $showingDetails) { details }
                .onChange(of: showingDetails) { _, shown in if !shown { focus = returnFocus } }
        }
        .padding(.horizontal, 14).padding(.vertical, 2)
        .background(row.change == nil ? AppPalette.surface : AppPalette.blueSoft.opacity(0.4))
        .overlay(alignment: .leading) { if row.change != nil { Rectangle().fill(AppPalette.blue).frame(width: 3) } }
        .overlay(alignment: .bottom) { Divider() }
    }

    @ViewBuilder private var status: some View {
        if let warning = row.warning {
            Text(groupedFailure ? "不可用" : warning)
                .lineLimit(row.item.canSelect && row.missing.isEmpty ? 1 : 2).help(warning)
        } else if row.item.route == "explicit" {
            Text("仅限点名").foregroundStyle(AppPalette.slate)
        } else if row.visible && row.change == nil {
            Text("线程可见").foregroundStyle(AppPalette.teal)
        }
    }

    private var details: some View {
        let item = row.item
        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top) {
                Text(item.key).font(.headline).textSelection(.enabled)
                Spacer()
                Button("完成") { showingDetails = false }.keyboardShortcut(.cancelAction)
            }
            if let plugin = item.pluginId { Text(plugin).foregroundStyle(AppPalette.slate).textSelection(.enabled) }
            Divider()
            LabeledContent("来源", value: item.canSelect ? "清单已识别" : "未通过核对")
            LabeledContent("正式配置", value: row.applied == nil ? "未共享" : "已应用")
            LabeledContent("当前草稿", value: row.change ?? (row.selected ? "已选" : "未选"))
            LabeledContent("调用方式", value: item.method)
            Text("扫描时 · \(item.status)").textSelection(.enabled)
            if let review = item.review { Text(review).foregroundStyle(AppPalette.amber) }
            if !item.requires.isEmpty { Text("依赖来源 · " + item.requires.joined(separator: "、")) }
            if !row.missing.isEmpty { Text("草稿缺少 · " + row.missing.joined(separator: "、")).foregroundStyle(AppPalette.amber) }
            if row.failedCheck { Text("已应用配置未通过核对").foregroundStyle(AppPalette.amber) }
            else if row.visible { Text("已应用配置在线程中可见").foregroundStyle(AppPalette.teal) }
            else if item.route == "explicit" { Text("仅限点名使用，普通线程不列出此技能。").foregroundStyle(AppPalette.slate) }
            if let last = row.lastCall {
                Text("最近调用 · \(BridgeDateTimeFormat.localShort(last.at)) · \(last.completed ? "已返回" : "未完成")")
            }
        }
        .frame(width: 330, alignment: .leading).padding()
    }
}

private struct SharingBatchSheet: View {
    @ObservedObject var store: BridgeStore
    let batch: SharingBatch
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let title = "\(batch.action.rawValue) \(batch.targets.count) 项"
        let valid = store.sharingGeneration == batch.generation && !store.draftConflict
        return VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.title3.weight(.semibold))
            Text(batch.source).font(.headline).textSelection(.enabled)
            Text("本来源匹配 \(batch.matched) 项，包含屏幕外的结果。只修改下面列出的草稿项。")
                .foregroundStyle(AppPalette.slate)
            if batch.action == .remove {
                let applied = batch.targets.filter { $0.applied != nil }.count
                Text("其中 \(applied) 项来自正式配置，应用草稿后将撤销共享。").foregroundStyle(AppPalette.red)
            } else if !batch.skippedSummary.isEmpty {
                Text(batch.skippedSummary).foregroundStyle(AppPalette.amber)
            }
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    ForEach(batch.targets) { row in
                        Text(row.item.name).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }.frame(maxHeight: 210)
            if !valid {
                Text("清单或草稿已更新，请关闭后重新核对。").foregroundStyle(AppPalette.amber)
            }
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(title, role: batch.action == .remove ? .destructive : nil) {
                    if store.applySharingBatch(batch) { dismiss() }
                }
                .buttonStyle(.borderedProminent)
                .tint(batch.action == .remove ? AppPalette.red : AppPalette.blue)
                .disabled(!valid || store.isBusy)
            }
        }
        .padding(20).frame(width: 450)
    }
}

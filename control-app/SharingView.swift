import AppKit
import SwiftUI
import UniformTypeIdentifiers

enum SharingPage: String, CaseIterable {
    case tools = "工具与插件", skills = "技能", general = "通用能力"
}

struct SharingNavigation {
    var page = SharingPage.tools
    var tools = SharingListState()
    var skills = SharingListState()
    // Temporary source lookup. Leave both normal lists and their anchors untouched.
    var lookup: SharingKind?
    var results = SharingListState()

    var current: SharingPage {
        guard let lookup else { return page }
        return lookup == .tools ? .tools : .skills
    }

    mutating func locate(_ kind: SharingKind, source: String, key: String = "") {
        results = SharingListState(query: SharingQuery(search: key, source: source))
        lookup = kind
    }
}

struct SharingListState {
    var query = SharingQuery()
    var folded: [String: Bool] = [:]

    func isFolded(_ group: SharingGroup) -> Bool {
        folded[group.id] ?? (group.commonFailure != nil && query.search.isEmpty && !query.selectedOnly && query.filter != .changed)
    }

    // Updating the current row while scrolling must not redraw the whole console.
    final class Anchor {
        var row: (id: String, source: String, point: UnitPoint)?
    }
    let anchor = Anchor()
}

struct SharingView: View {
    @ObservedObject var store: BridgeStore
    @Binding var navigation: SharingNavigation
    let review: () -> Void
    @State private var choosingFolders = false
    @State private var checking = false
    @State private var access: MemberAccess?
    @State private var failure: String?
    @State private var showingHelp = false
    @State private var showingSource = false
    @State private var showingWarnings = false
    @State private var showingAccess = false

    private var scanFailed: Bool { store.inventory == nil && store.inventoryRefreshWarning != nil }
    private var firstShare: Bool {
        SharingKind.allCases.allSatisfy { $0.selections(store.snapshot?.config).isEmpty }
    }
    private var needsSetup: Bool {
        store.inventory?.items.isEmpty != false && firstShare
            && SharingKind.allCases.allSatisfy { $0.selections(store.draft).isEmpty }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                header
                categories
                if navigation.current != .general && needsSetup {
                    setup
                } else if let kind = navigation.lookup {
                    catalog(kind, state: $navigation.results)
                } else {
                    switch navigation.page {
                    case .tools: catalog(.tools, state: $navigation.tools)
                    case .skills: catalog(.skills, state: $navigation.skills)
                    case .general: ScrollView { general }
                    }
                }
            }
            .disabled(store.draft == nil || store.draftConflict || checking || store.isBusy)
            footer
        }
        .padding(.horizontal, 20).padding(.top, 18)
        .onChange(of: store.snapshot?.digest) { _, _ in
            access = nil
            failure = nil
            showingAccess = false
            navigation.lookup = nil
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text("共享范围").font(.system(size: 24, weight: .bold)).foregroundStyle(AppPalette.navy)
                Text("所有私聊成员共用，读取范围由来源账号决定。")
                    .font(.callout).foregroundStyle(AppPalette.slate)
            }
            Spacer(minLength: 0)
            if navigation.current != .general && !needsSetup {
                if checking || store.inventoryRefreshing { ProgressView().controlSize(.small) }
                refreshButton
                Button { Task { await verify() } } label: {
                    Label("核对已生效", systemImage: "checkmark.shield")
                }
                .disabled(store.snapshot?.config.value(at: ["members", "enabled"])?.boolValue != true)
                .help("只核对已应用的配置。创建临时只读线程，不包含未应用的草稿。")
            }
        }
    }

    private var refreshButton: some View {
        Button {
            access = nil
            failure = nil
            Task { await store.refreshInventory() }
        } label: { Label(scanFailed ? "重试刷新" : "刷新清单", systemImage: "arrow.clockwise") }
        .disabled(store.inventoryRefreshing).help("重新发现本机 Codex 能力，可能连接来源")
    }

    private var setup: some View {
        let title = scanFailed ? "清单刷新失败" : store.inventoryIsCurrent ? "这次没有找到可共享的工具或技能"
            : store.hasScannedInventory ? "清单已失效，请重新刷新" : "先发现本机的工具和技能"
        let warnings = (store.inventory?.warnings ?? [store.inventoryRefreshWarning].compactMap { $0 })
            + (store.inventory?.notes ?? [])
        return VStack(spacing: 12) {
            Image(systemName: scanFailed ? "exclamationmark.triangle" : "square.stack.3d.up")
                .font(.largeTitle).foregroundStyle(scanFailed ? AppPalette.amber : AppPalette.blue)
                .accessibilityHidden(true)
            Text(title).font(.title3.bold()).foregroundStyle(AppPalette.navy)
            Text(navigation.current == .skills
                 ? "先在本机 Codex 启用技能。项目里的技能可从右上角「技能目录」添加。"
                 : "只列出这台 Mac 当前用户在 Codex 启用的来源。基础私聊无需选择工具。")
                .fixedSize(horizontal: false, vertical: true)
            if !warnings.isEmpty {
                ScrollView { Text(warnings.joined(separator: "\n")).textSelection(.enabled) }
                    .frame(maxHeight: 86)
            }
            Text("刷新可能连接来源或要求登录。选择只会修改草稿，预览并应用后才会共享。")
                .font(.callout).foregroundStyle(AppPalette.slate)
            if store.inventoryRefreshing { ProgressView() }
            else { refreshButton.buttonStyle(.borderedProminent).controlSize(.large) }
        }
        .multilineTextAlignment(.center).frame(maxWidth: 410).padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(AppPalette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(AppPalette.line) }
    }

    private var categories: some View {
        HStack(spacing: 16) {
            ForEach(SharingPage.allCases, id: \.self) { page in
                let active = navigation.current == page
                Button { navigation.lookup = nil; navigation.page = page } label: {
                    HStack(spacing: 5) {
                        Text(page.rawValue)
                        if page != .general, store.inventoryIsCurrent, let items = store.inventory?.items {
                            Text("\(items.filter { $0.kind == (page == .tools ? .tools : .skills) }.count)")
                                .font(.caption).monospacedDigit()
                        }
                    }
                    .fontWeight(active ? .semibold : .regular)
                    .foregroundStyle(active ? AppPalette.blue : AppPalette.slate)
                    .padding(.vertical, 7).contentShape(Rectangle())
                    .overlay(alignment: .bottom) { if active { Capsule().fill(AppPalette.blue).frame(height: 2) } }
                }
                .buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
            }
            Spacer(minLength: 0)
            if navigation.current == .skills {
                Button("技能目录") { showingSource = true }
                    .popover(isPresented: $showingSource) { source.frame(width: 390).padding() }
            }
            if navigation.current != .general {
                Button { showingHelp = true } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "info.circle")
                        if store.inventoryIsCurrent, let date = store.inventory?.capturedAt {
                            Text("已刷新 \(BridgeDateTimeFormat.localShort(date)) ·")
                        }
                        Text("找不到或选不了？")
                    }
                    .font(.caption).foregroundStyle(AppPalette.slate)
                }
                .buttonStyle(.plain)
                .popover(isPresented: $showingHelp) {
                    SharingDiscoveryHelp(inventory: store.inventory, page: navigation.current)
                }
            }
        }
    }

    private func catalog(_ kind: SharingKind, state: Binding<SharingListState>) -> some View {
        let missing = kind == .skills && store.inventoryIsCurrent ? store.inventory?.missingDependencies(in: store.draft) : nil
        let catalog = SharingCatalog(kind: kind, items: store.sharedItems(kind), draft: store.draft,
                                     applied: store.snapshot?.config, missing: missing ?? [:],
                                     access: access, query: state.wrappedValue.query)
        return VStack(spacing: 0) {
            if navigation.lookup != nil {
                HStack {
                    Button { navigation.lookup = nil } label: {
                        Label("返回" + navigation.page.rawValue, systemImage: "chevron.backward")
                    }.buttonStyle(.bordered).controlSize(.small)
                    Text("临时查看来源，返回后保留原来的筛选和位置。")
                        .font(.callout).foregroundStyle(AppPalette.slate)
                    Spacer()
                }
                .padding(.horizontal, 14).padding(.top, 9)
            }
            SharingFilters(catalog: catalog, query: state.query)
            messages(catalog)
            Divider()
            SharingList(store: store, catalog: catalog, state: state) { source in
                navigation.locate(.tools, source: source)
            }
        }
        .background(AppPalette.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(AppPalette.line) }
    }

    @ViewBuilder private func messages(_ catalog: SharingCatalog) -> some View {
        if let access {
            Button { showingAccess = true } label: {
                HStack {
                    Text("正式核对 · 线程可见 \(access.tools.count) 个工具、\(access.skills.count) 个技能")
                    if !access.unavailable.isEmpty {
                        Text("\(access.unavailable.count) 项未通过").foregroundStyle(AppPalette.amber)
                    }
                    Spacer()
                    Text("查看详情")
                }.padding(.horizontal, 14).padding(.vertical, 7).contentShape(Rectangle())
            }
            .buttonStyle(.plain).font(.callout)
            .foregroundStyle(access.unavailable.isEmpty ? AppPalette.teal : AppPalette.navy)
            .background(access.unavailable.isEmpty ? AppPalette.tealSoft : AppPalette.amberSoft)
            .popover(isPresented: $showingAccess) {
                SharingCheckDetails(access: access, store: store) { kind, key in
                    showingAccess = false
                    let source = key.split(separator: "/", maxSplits: 1).first.map(String.init) ?? key
                    navigation.locate(kind, source: source, key: key)
                }
            }
        }
        let unavailable = store.inventoryIsCurrent ? catalog.unavailableReasons : []
        let warnings = [failure, scanFailed ? store.inventoryRefreshWarning : nil].compactMap { $0 }
            + (store.inventory?.warnings ?? []) + unavailable
        if let first = warnings.first {
            Button { showingWarnings = true } label: {
                HStack {
                    Image(systemName: "exclamationmark.triangle")
                    Text(failure != nil ? "正式核对未完成 · \(first)" : scanFailed ? "清单刷新失败 · \(first)"
                         : !unavailable.isEmpty ? "本类全部来源暂不可用，已选项仍可移除。" : first)
                        .lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Text("查看原因").fixedSize()
                }.padding(.horizontal, 14).padding(.vertical, 7).contentShape(Rectangle())
            }
            .buttonStyle(.plain).font(.callout).foregroundStyle(AppPalette.amber).background(AppPalette.amberSoft)
            .popover(isPresented: $showingWarnings) {
                ScrollView { Text(warnings.joined(separator: "\n\n")).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
                    .frame(width: 380, height: 180).padding()
            }
        } else if !store.inventoryIsCurrent && !catalog.sources.isEmpty && !store.draftConflict {
            hint("当前只列出已有选择，可移除。新增或重新确认前，请先刷新清单。")
        } else if store.inventoryIsCurrent && !catalog.sources.isEmpty && firstShare {
            hint("勾选后先查看草稿，生成变更清单并确认应用，再核对已生效。")
        }
    }

    private func hint(_ message: String) -> some View {
        Label(message, systemImage: "info.circle").font(.callout)
            .foregroundStyle(AppPalette.navy).frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14).padding(.vertical, 7).background(AppPalette.blueSoft)
    }

    private func selectionSummary(_ kind: SharingKind) -> String {
        let old = kind.selections(store.snapshot?.config).count
        let new = kind.selections(store.draft).count
        return (kind == .tools ? "工具 " : "技能 ") + (old == new ? "\(new)" : "\(old) → \(new)")
    }

    private var footer: some View {
        let changes = store.sharingChanges
        let total = changes.total
        let summary = [("待添加", changes.added), ("待移除", changes.removed), ("待更新", changes.updated),
                       ("其他设置", changes.other)].compactMap { $1 > 0 ? "\($0) \($1)" : nil }.joined(separator: " · ")
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(selectionSummary(.tools) + "　" + selectionSummary(.skills))
                    .fontWeight(.semibold).monospacedDigit().foregroundStyle(AppPalette.navy)
                if store.draftConflict {
                    Text("正式配置已更新，草稿已保留。请到变更与回滚处理冲突。")
                        .font(.callout).foregroundStyle(AppPalette.red)
                } else {
                    Text(total == 0 ? "草稿与已应用配置一致" : "正式 → 草稿 · " + summary)
                        .font(.caption).foregroundStyle(AppPalette.slate)
                }
            }
            Spacer(minLength: 0)
            if let first = store.lastSharingAddition.first {
                CompactActionButton("撤销新增 \(store.lastSharingAddition.count) 项", systemImage: "arrow.uturn.backward") {
                    store.undoSharingAddition()
                }
                .help("仅撤销上一次在 \(first.kind.title) 中批量添加的 \(first.source) 项目")
                .disabled(checking || store.isBusy || store.draftConflict)
            }
            Button(action: review) {
                Label(store.draftConflict ? "处理草稿冲突" : total == 0 ? "查看草稿" : "查看草稿 · 共 \(total) 项",
                      systemImage: "pencil.and.list.clipboard")
            }
            .buttonStyle(.borderedProminent).tint(store.draftConflict ? AppPalette.red : AppPalette.blue)
            .disabled(!store.hasChanges || store.isBusy || checking)
        }.padding(.vertical, 11)
    }

    private func verify() async {
        checking = true
        failure = nil
        access = nil
        let digest = store.snapshot?.digest
        defer { checking = false }
        do {
            let result = try await store.readConsole("memberAccess", as: MemberAccess.self)
            if store.snapshot?.digest == digest { access = result }
        } catch {
            if store.snapshot?.digest == digest { failure = error.localizedDescription }
        }
    }

    private var source: some View {
        let root = store.stringValue(["members", "sharing", "skillRoot"])
        return VStack(alignment: .leading, spacing: 12) {
            Text("项目技能目录").font(.headline)
            Text("可选项目根目录、项目中的 .agents/skills、其中的分组或单个技能文件夹。")
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Text(root.isEmpty ? "使用本机 Codex 已发现的技能" : root)
                    .lineLimit(2).truncationMode(.middle).textSelection(.enabled)
                Spacer()
                #if BRIDGE_PREVIEW
                Button("使用示例目录") { store.setSkillRoot("/Example/Skills") }
                #else
                Button("选择目录…") {
                    let panel = NSOpenPanel()
                    panel.canChooseDirectories = true
                    panel.showsHiddenFiles = true
                    panel.canChooseFiles = false
                    panel.allowsMultipleSelection = false
                    if panel.runModal() == .OK, let url = panel.url { store.setSkillRoot(url.path) }
                }
                #endif
                if !root.isEmpty { Button("移除") { store.setSkillRoot(nil) } }
            }
            Text("选择目录只用于发现技能，不会共享项目文件。更换或移除目录后请刷新清单。")
                .font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
            Button("刷新清单（可能连接来源）") {
                showingSource = false
                Task { await store.refreshInventory() }
            }
            .disabled(store.inventoryRefreshing || store.isBusy)
            .help("可能连接来源或要求登录，只会更新清单")
        }
    }

    private var folders: some View {
        let roots = store.readOnlyRoots
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("共享只读目录").fontWeight(.medium)
                Spacer()
                if !roots.isEmpty { refreshButton }
                #if BRIDGE_PREVIEW
                Button("添加示例目录") { store.setReadOnlyRoots(roots + ["/Example/Shared"]) }
                #else
                Button("添加目录…") { choosingFolders = true }
                #endif
            }
            Text("所有私聊成员都能读取所选目录及子目录，包括隐藏文件。先移出私人资料、凭据和相关硬链接。网盘请选已下载的团队资料子目录。移除所有目录可关闭本机命令读取。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if store.inventoryRefreshing {
                ProgressView("正在核对目录…").controlSize(.small)
            } else if scanFailed, let warning = store.inventoryRefreshWarning {
                InlineNotice(icon: "exclamationmark.triangle", text: warning, tone: .warning)
            } else if !roots.isEmpty {
                let count = store.inventory?.rootIssues?.count ?? 0
                Text(store.inventoryIsCurrent ? "上次刷新时，\(roots.count - count) 个目录可用，\(count) 个暂停读取。"
                     : "刷新清单可核对目录是否在线，可能连接工具来源。")
                    .font(.callout).foregroundStyle(.secondary)
                if store.inventoryIsCurrent && count > 0 {
                    Text("请重新连接原目录、确认读取权限后刷新，或移除失效目录。其他目录仍可用。")
                        .font(.callout).foregroundStyle(AppPalette.amber).fixedSize(horizontal: false, vertical: true)
                }
            }
            ForEach(roots, id: \.self) { root in
                HStack {
                    Label(root, systemImage: "folder").lineLimit(2).truncationMode(.middle)
                        .textSelection(.enabled).help(root)
                    if store.inventoryIsCurrent, let index = roots.firstIndex(of: root),
                       let issue = store.inventory?.rootIssues?.first(where: { $0.index == index }) {
                        Label(issue.reason, systemImage: "externaldrive.badge.exclamationmark")
                            .font(.callout).foregroundStyle(AppPalette.amber)
                            .fixedSize()
                            .help("当前不会读取。请重新连接原目录后刷新，或从草稿中移除。")
                    }
                    Spacer()
                    Button("移除") { store.setReadOnlyRoots(roots.filter { $0 != root }) }
                        .accessibilityLabel("移除目录 \(root)")
                }
            }
        }
        #if !BRIDGE_PREVIEW
        .fileImporter(isPresented: $choosingFolders, allowedContentTypes: [.folder], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                store.setReadOnlyRoots(store.readOnlyRoots + urls.map(\.path))
            case .failure(let error):
                store.errorMessage = error.localizedDescription
            }
        }
        #endif
    }

    private var general: some View {
        SectionCard(title: "通用能力", subtitle: "技能与工具不能自行开启这些权限。", accent: AppPalette.teal) {
            option("readAttachments", "读取会话附件", "只读取本次对话选中的文件和图片。")
            Divider()
            option("createFiles", "生成并交付文件", "生成表格、文档、图片和其他成品。关闭后，超长回复也不会转换为 Markdown 附件。")
            Divider()
            option("publicSearch", "联网搜索", "Codex 可根据当前对话自行搜索。检索词会发到外部，可能包含内部信息。\n用 /attachments only 仅处理附件时，不提供搜索或内部查询。")
            Divider()
            folders
        }
    }

    private func option(_ key: String, _ title: String, _ detail: String) -> some View {
        let path = ["members", "sharing", key]
        return Toggle(isOn: Binding(get: { store.boolValue(path) }, set: { store.setBool(path, value: $0) })) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).fontWeight(.medium)
                Text(detail).font(.callout).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }.toggleStyle(.switch).tint(AppPalette.teal)
    }
}

private struct SharingCheckDetails: View {
    let access: MemberAccess
    @ObservedObject var store: BridgeStore
    let locate: (SharingKind, String) -> Void

    var body: some View {
        let applied = store.snapshot?.config
        let tools = access.failedKeys(.tools, applied: applied)
        let skills = access.failedKeys(.skills, applied: applied)
        let explicit = access.explicitSkills(in: store.inventory?.items ?? [], applied: applied)
        let unknown = Set(access.unavailable).subtracting(tools).subtracting(skills)
        return VStack(alignment: .leading, spacing: 10) {
            Text("已应用配置 r\(store.revision) · \(BridgeDateTimeFormat.localShort(access.checkedAt))")
                .font(.headline)
            Text("普通私聊线程可见 \(access.tools.count) 个工具、\(access.skills.count) 个技能。核对不包含草稿，也不会发起业务调用。")
                .foregroundStyle(AppPalette.slate)
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    section("未通过核对的工具", .tools, tools.sorted())
                    section("未通过核对的技能", .skills, skills.sorted())
                    if !unknown.isEmpty {
                        Text("未匹配到正式清单的标识").foregroundStyle(AppPalette.amber)
                        Text(unknown.sorted().joined(separator: "\n")).textSelection(.enabled)
                    }
                    if access.unavailable.isEmpty {
                        Label("本次核对没有未通过项", systemImage: "checkmark.circle").foregroundStyle(AppPalette.teal)
                    }
                    if !explicit.isEmpty {
                        Text("仅限点名的技能不进入普通线程。").foregroundStyle(AppPalette.slate)
                        section("仅限点名", .skills, explicit)
                    }
                    if !access.calls.isEmpty {
                        Text("最近调用 · 每个工具只列最近一次，已返回仅表示调用结束。")
                            .font(.callout).foregroundStyle(AppPalette.slate)
                        ForEach(access.calls) { call in
                            link(.tools, call.key, "\(BridgeDateTimeFormat.localShort(call.at)) · \(call.completed ? "已返回" : "未完成")")
                        }
                    }
                }
            }.frame(maxHeight: 250)
        }
        .frame(width: 410, alignment: .leading).padding()
    }

    @ViewBuilder private func section(_ title: String, _ kind: SharingKind, _ keys: [String]) -> some View {
        if !keys.isEmpty {
            Text("\(title) · \(keys.count)").fontWeight(.semibold)
            ForEach(keys, id: \.self) { key in link(kind, key, "定位") }
        }
    }

    private func link(_ kind: SharingKind, _ key: String, _ action: String) -> some View {
        Button { locate(kind, key) } label: {
            HStack {
                Text(key).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Text(action).font(.callout).foregroundStyle(AppPalette.blue).fixedSize()
                Image(systemName: "chevron.right").font(.caption)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityHint("定位到\(kind.title)中的这项能力")
    }
}

private struct SharingDiscoveryHelp: View {
    let inventory: CapabilityInventory?
    let page: SharingPage

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let inventory {
                    Text("本次刷新").font(.headline)
                    let count = inventory.items.filter { $0.kind == (page == .tools ? .tools : .skills) }
                    Text("找到 \(count.count) 项，其中 \(count.filter { !$0.canSelect }.count) 项未通过来源或权限核对。")
                    if !inventory.warnings.isEmpty {
                        Text(inventory.warnings.joined(separator: "\n")).foregroundStyle(AppPalette.amber)
                    }
                    if let notes = inventory.notes, !notes.isEmpty { Text(notes.joined(separator: "\n")) }
                    Divider()
                }
                Text("清单里找不到").font(.headline)
                Text("先清除搜索和筛选。在运行服务的 Mac 上，用同一个用户打开 Codex，检查来源是否启用，再刷新清单。系统技能和平台托管来源不参与共享。")
                if page == .skills {
                    Text("项目技能请点「技能目录」。确认项目下有 .agents/skills/技能文件夹/SKILL.md，文件开头有 name 和 description。")
                } else {
                    Text("请在 Codex 中确认 MCP 服务已连接、已登录且能列出工具。安装插件后仍需启用其来源。")
                }
                Text("看到但不能选").font(.headline)
                Text(page == .skills
                     ? "点技能名称查看原因。遇到「缺依赖」，点「定位依赖」选择对应的只读工具，再返回核对。"
                     : "点工具名称查看原因。仅在核实工具和账号只读后使用「单独确认」。写入、逐次询问或额外资源不能通过批量添加放行。")
                Text("勾选只改草稿。确认应用后，所有私聊成员共用所选能力和来源账号的可读范围。")
                    .foregroundStyle(AppPalette.amber)
            }
            .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled).padding()
        }
        .frame(width: 400, height: 370)
    }
}

private struct SharingFilters: View {
    let catalog: SharingCatalog
    @Binding var query: SharingQuery
    @FocusState private var searching: Bool

    var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                HStack(spacing: 7) {
                    Button { searching = true } label: {
                        Image(systemName: "magnifyingglass")
                    }
                    .buttonStyle(.plain).keyboardShortcut("f").accessibilityLabel("搜索能力")
                    TextField("搜索名称、来源、插件或状态", text: $query.search)
                        .textFieldStyle(.plain).focused($searching)
                        .accessibilityLabel("搜索名称、来源、插件或状态")
                    if query.search.isEmpty {
                        Text("⌘ F").font(.caption).accessibilityHidden(true)
                    } else {
                        Button { query.search = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                        }.buttonStyle(.plain).accessibilityLabel("清除搜索")
                    }
                }
                .padding(.horizontal, 9).frame(minHeight: 32)
                .background(AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 7))
                .overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(searching ? AppPalette.blue : AppPalette.line) }
                Picker("来源", selection: $query.source) {
                    Text("全部来源 · \(catalog.sources.count)").tag("")
                    if !query.source.isEmpty && !catalog.sources.contains(query.source) {
                        Text(query.source).tag(query.source)
                    }
                    ForEach(catalog.sources, id: \.self) { Text($0).tag($0) }
                }
                .labelsHidden().pickerStyle(.menu).frame(width: 190).accessibilityLabel("按来源筛选")
                .help(query.source.isEmpty ? "按来源筛选" : query.source)
            }
            HStack(spacing: 4) {
                ForEach(catalog.filters, id: \.self) { filter in
                    let active = query.filter == filter
                    Button { query.filter = filter } label: {
                        Text("\(filter.rawValue) \(catalog.counts[filter, default: 0])")
                            .monospacedDigit().fontWeight(active ? .semibold : .regular)
                            .padding(.horizontal, 9).frame(minHeight: 26)
                            .background(active ? AppPalette.blueSoft : .clear, in: RoundedRectangle(cornerRadius: 7))
                            .foregroundStyle(active ? AppPalette.blue : AppPalette.slate)
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
                }
                Spacer(minLength: 0)
                Toggle("仅已选 \(catalog.selectedCount)", isOn: $query.selectedOnly)
                    .toggleStyle(.checkbox).monospacedDigit()
            }.font(.callout)
        }.padding(.horizontal, 14).padding(.vertical, 11)
    }
}

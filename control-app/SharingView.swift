import AppKit
import SwiftUI
import UniformTypeIdentifiers

private enum SharingPage: String, CaseIterable {
    case skills = "技能", tools = "工具与插件", general = "通用能力"
    var kind: SharingKind { self == .skills ? .skills : .tools }
}

struct SharingView: View {
    @ObservedObject var store: BridgeStore
    let review: () -> Void
    @State private var page = SharingPage.tools
    @State private var search = ""
    @State private var selectedOnly = false
    @State private var unavailableOnly = false
    @State private var choosingFolders = false
    @State private var checking = false
    @State private var access: MemberAccess?
    @State private var failure: String?

    private var kind: SharingKind { page.kind }
    private var selected: [String: String] { kind.selections(store.draft) }
    private var applied: [String: String] { kind.selections(store.snapshot?.config) }
    private var missing: [String: [String]] {
        store.inventoryIsCurrent ? store.inventory?.missingDependencies(in: store.draft) ?? [:] : [:]
    }
    private var rows: [SharingItem] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let selection = selected
        let missing = self.missing
        return store.sharedItems(kind).filter { row in
            (!selectedOnly || selection[row.key] != nil)
            && (!unavailableOnly || !row.canSelect || (selection[row.key] != nil && selection[row.key] != row.pin)
                || missing[row.id] != nil || access?.unavailable.contains(row.key) == true)
            && (query.isEmpty || [row.key, row.pluginId, row.status, row.method, missing[row.id]?.joined(separator: " ")].compactMap { $0 }
                .contains { $0.localizedCaseInsensitiveContains(query) })
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    PageHeader(title: "共享范围", subtitle: "所有私聊使用同一范围。Codex 自主选择已共享的技能和工具。")
                    Spacer()
                    if store.hasChanges { Button("查看变更", action: review).buttonStyle(.borderedProminent) }
                }
                HStack {
                    Picker("共享类别", selection: $page) {
                        ForEach(SharingPage.allCases, id: \.self) { item in Text(item.rawValue).tag(item) }
                    }
                    .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 340)
                    Spacer()
                    Text("草稿 · \(SharingKind.skills.selections(store.draft).count) 个技能，\(SharingKind.tools.selections(store.draft).count) 个工具")
                        .font(.callout).foregroundStyle(AppPalette.slate)
                }
                if page == .general { general }
                else {
                    controls
                    if page == .skills { source }
                    catalog
                }
            }
            .consolePagePadding()
        }
        .disabled(store.draft == nil || store.draftConflict || checking)
        .onChange(of: page) { _, _ in search = ""; selectedOnly = false; unavailableOnly = false }
        .onChange(of: store.revision) { _, _ in access = nil; failure = nil }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button { Task { access = nil; failure = nil; await store.refreshInventory() } } label: {
                    Label("刷新本机清单", systemImage: "arrow.clockwise")
                }
                .disabled(store.inventoryRefreshing)
                Button { Task { await verify() } } label: {
                    Label("核对已生效范围", systemImage: "checkmark.shield")
                }
                .disabled(store.snapshot?.config.value(at: ["members", "enabled"])?.boolValue != true)
                if store.inventoryRefreshing || checking { ProgressView().controlSize(.small) }
                Spacer()
                if store.inventoryIsCurrent, let inventory = store.inventory {
                    Text("发现 \(inventory.items.filter { $0.kind == kind }.count) 项 · \(BridgeDateTimeFormat.localShort(inventory.capturedAt))")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Text("刷新可能连接本机来源。核对时只创建只读临时线程，不提交模型回合。勾选后请预览并应用草稿。")
                .font(.callout).foregroundStyle(AppPalette.slate)
            if kind == .tools {
                Text("所有私聊成员共用来源账号的可读范围。工具说明更新会自动生效。带有单独确认提示的工具不会被批量选中。")
                    .font(.callout).foregroundStyle(AppPalette.amber)
            } else {
                Text("技能正文和已授权文档更新后可继续使用。来源、调用方式、依赖或可读文件范围变化时，请重新确认受影响的技能。")
                    .font(.callout).foregroundStyle(AppPalette.slate)
            }
            if let access {
                Text("已应用范围 · 普通私聊线程可见 \(access.skills.count) 个技能、\(access.tools.count) 个工具 · \(BridgeDateTimeFormat.localShort(access.checkedAt))")
                    .foregroundStyle(AppPalette.teal)
                if !access.unavailable.isEmpty {
                    Text("已选但未通过核对 · " + access.unavailable.joined(separator: "、"))
                        .font(.callout).foregroundStyle(AppPalette.amber)
                }
                Text("普通私聊始终提供已核对的只读工具，由 Codex 自主选用。须点名的技能另计。最近 500 次调用只记录工具是否返回。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let failure { InlineNotice(icon: "exclamationmark.triangle", text: failure, tone: .warning) }
            if let warning = store.inventoryRefreshWarning { Text(warning).foregroundStyle(AppPalette.amber) }
            else if let warnings = store.inventory?.warnings, !warnings.isEmpty {
                Text(warnings.joined(separator: "\n")).foregroundStyle(AppPalette.amber)
            }
            HStack {
                TextField("搜索名称、来源或状态", text: $search).textFieldStyle(.roundedBorder)
                Toggle("只看已选", isOn: $selectedOnly)
                Toggle("只看异常", isOn: $unavailableOnly)
            }
        }
        .padding(16).background(.white, in: RoundedRectangle(cornerRadius: 14))
    }

    private func verify() async {
        checking = true
        failure = nil
        access = nil
        defer { checking = false }
        do { access = try await store.readConsole("memberAccess", as: MemberAccess.self) }
        catch { failure = error.localizedDescription }
    }

    private var source: some View {
        let root = store.stringValue(["members", "sharing", "skillRoot"])
        return DisclosureGroup("额外的技能发现目录") {
            HStack {
                Text(root.isEmpty ? "使用本机 Codex 已发现的技能" : root)
                    .lineLimit(2).truncationMode(.middle).textSelection(.enabled)
                Spacer()
                Button("选择目录…") {
                    let panel = NSOpenPanel()
                    panel.canChooseDirectories = true
                    panel.canChooseFiles = false
                    panel.allowsMultipleSelection = false
                    if panel.runModal() == .OK, let url = panel.url { store.setSkillRoot(url.resolvingSymlinksInPath().path) }
                }
                if !root.isEmpty { Button("移除") { store.setSkillRoot(nil) } }
            }
            Text("此处只用于发现技能。变更后请重新刷新。目录读取权限在通用能力中另行选择。")
                .font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        }.disclosureGroupStyle(ConsoleDisclosureStyle())
    }

    @ViewBuilder private var catalog: some View {
        let groups = Dictionary(grouping: rows, by: \.source)
        let missing = self.missing
        if groups.isEmpty {
            let scanned = store.inventoryIsCurrent
            SectionCard(title: scanned ? "没有匹配的能力" : "尚未刷新本机清单") {
                Text(scanned ? "可以调整搜索条件，或在 Codex 中检查来源是否已启用。" : "刷新后可从当前 Mac 的 Codex 中选择要共享的能力。")
                    .foregroundStyle(.secondary)
            }
        } else {
            LazyVStack(alignment: .leading, spacing: 14) {
                ForEach(groups.keys.sorted(), id: \.self) { name in
                    if let items = groups[name] { group(name, items, missing) }
                }
            }
        }
    }

    private func group(_ name: String, _ items: [SharingItem], _ missing: [String: [String]]) -> some View {
        let selection = selected
        let additions = items.filter { $0.canSelectInBulk && selection[$0.key] == nil }
        let removals = items.filter { selection[$0.key] != nil }
        let stale = removals.filter { $0.canSelectInBulk && $0.pin != selection[$0.key] }
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(name).font(.headline).foregroundStyle(AppPalette.navy).lineLimit(2)
                Text("\(removals.count) / \(items.count)").foregroundStyle(.secondary).monospacedDigit()
                Spacer()
                if !stale.isEmpty {
                    Button("重新确认 \(stale.count) 项") { store.chooseShared(stale, enabled: true, reconfirm: true) }
                        .accessibilityLabel("重新确认 \(name) 当前可见的 \(stale.count) 个已选变更项，仅更新草稿")
                }
                Button("选择可见项") { store.chooseShared(additions, enabled: true) }
                    .disabled(additions.isEmpty).accessibilityLabel("选择 \(name) 当前可见的 \(additions.count) 项")
                Button("撤销可见项") { store.chooseShared(removals, enabled: false) }
                    .disabled(removals.isEmpty).accessibilityLabel("撤销 \(name) 当前可见的 \(removals.count) 项")
            }.padding(.bottom, 6)
            ForEach(items) { item in
                Divider()
                choice(item, pin: selection[item.key], missing: missing[item.id] ?? [])
            }
        }.padding(16).background(.white, in: RoundedRectangle(cornerRadius: 14))
    }

    private func choice(_ item: SharingItem, pin: String?, missing: [String]) -> some View {
        let visible = (kind == .skills ? access?.skills : access?.tools)?.contains(item.key) == true
        let changed = pin != applied[item.key]
        let stale = pin != nil && item.pin != pin
        let last = kind == .tools ? access?.calls.first(where: { $0.key == item.key }) : nil
        let binding = Binding(get: { pin != nil }, set: { store.chooseShared([item], enabled: $0) })
        return HStack {
            SharedChoiceRow(title: "共享 \(item.key)，\(item.review ?? item.status)", selected: binding,
                            available: pin != nil || item.canSelectInBulk) {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.name).font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                        if let plugin = item.pluginId, plugin != item.source { Text(plugin).font(.caption).foregroundStyle(.secondary) }
                        if !item.canSelect || stale {
                            Text(stale && item.pin != nil ? "共享范围或来源已变更，请复核后重新确认" : item.status)
                                .font(.callout).foregroundStyle(AppPalette.amber)
                        }
                        if let review = item.review {
                            Text(review).font(.callout).foregroundStyle(AppPalette.amber).fixedSize(horizontal: false, vertical: true)
                        }
                        if !missing.isEmpty {
                            Text("草稿缺少依赖 · " + missing.joined(separator: "、"))
                                .font(.callout).foregroundStyle(AppPalette.amber)
                        } else if !item.requires.isEmpty {
                            Text("已选依赖 · " + item.requires.joined(separator: "、"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        if let last {
                            Text("最近调用 · \(BridgeDateTimeFormat.localShort(last.at)) · \(last.completed ? "已返回" : "未完成")")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 6)
                    if changed { StatusBadge(text: pin != nil ? "待应用" : "待撤销", tone: .blue) }
                    else if visible && !stale { StatusBadge(text: "线程可见", tone: .success) }
                    else if item.verified && pin != nil && !stale && missing.isEmpty { StatusBadge(text: "已核对来源", tone: .neutral) }
                    StatusBadge(text: item.method, tone: item.canSelect ? .neutral : .warning)
                }
                .padding(.vertical, 6)
            }
            if stale, item.canSelect, item.review != nil {
                Button("单独确认") { store.chooseShared([item], enabled: true, reconfirm: true) }
                    .accessibilityLabel("确认 \(item.key) 的只读权限，仅更新草稿")
            }
        }
    }

    private var folders: some View {
        let roots = store.readOnlyRoots
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("共享只读目录").fontWeight(.medium)
                Spacer()
                Button("添加目录…") { choosingFolders = true }
            }
            Text("所有私聊成员都能通过 Codex 读取所选目录及其子目录，包括隐藏文件和配置文件。请先移出私人资料、凭据和指向它们的硬链接。移除全部目录可关闭本机命令读取。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ForEach(roots, id: \.self) { root in
                HStack {
                    Label(root, systemImage: "folder").lineLimit(2).truncationMode(.middle)
                        .textSelection(.enabled).help(root)
                    Spacer()
                    Button("移除") { store.setReadOnlyRoots(roots.filter { $0 != root }) }
                        .accessibilityLabel("移除目录 \(root)")
                }
            }
        }
        .fileImporter(isPresented: $choosingFolders, allowedContentTypes: [.folder], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                store.setReadOnlyRoots(store.readOnlyRoots + urls.map { $0.resolvingSymlinksInPath().path })
            case .failure(let error):
                failure = error.localizedDescription
            }
        }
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
            if let failure { Text(failure).font(.callout).foregroundStyle(.red) }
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

struct SharedChoiceRow<Label: View>: View {
    let title: String
    @Binding var selected: Bool
    var available = true
    @ViewBuilder let label: Label

    var body: some View {
        HStack(spacing: 0) {
            FullWidthActionRow(minHeight: 40) { selected.toggle() } label: {
                label.padding(.horizontal, 5)
            }
            .focusable(false)
            .allowsHitTesting(available)
            .accessibilityHidden(true)
            Toggle(title, isOn: $selected).labelsHidden().toggleStyle(.checkbox)
                .disabled(!available)
                .accessibilityLabel(Text(title))
        }
    }
}

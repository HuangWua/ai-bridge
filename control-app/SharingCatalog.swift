import Foundation

enum SharingFilter: String {
    case all = "全部", available = "可直接选", abnormal = "异常", manual = "单独确认", dependency = "缺依赖", changed = "有变更"
}

struct SharingQuery: Equatable {
    var search = ""
    var source = ""
    var filter = SharingFilter.all
    var selectedOnly = false
}

extension MemberAccess {
    // The helper returns untyped failure keys for the applied revision only.
    func failedKeys(_ kind: SharingKind, applied: JSONValue?) -> Set<String> {
        Set(unavailable).intersection(kind.selections(applied).keys)
            .subtracting(kind == .tools ? tools : skills)
    }

    func explicitSkills(in items: [SharingItem], applied: JSONValue?) -> [String] {
        let pins = SharingKind.skills.selections(applied)
        let reported = Set(skills + unavailable)
        return items.compactMap { item in
            guard item.kind == .skills, item.route == "explicit", let pin = item.pin,
                  pins[item.key] == pin, !reported.contains(item.key) else { return nil }
            return item.key
        }.sorted()
    }
}

/// Project the current draft onto discovery results. Scan-time selection flags can be out of date.
struct SharingRow: Identifiable {
    let item: SharingItem
    let pin: String?
    let applied: String?
    let missing: [String]
    let failedCheck: Bool
    let visible: Bool
    let lastCall: MemberAccess.Call?

    var id: String { item.id }
    var selected: Bool { pin != nil }
    var stale: Bool { selected && pin != item.pin }
    var needsReview: Bool { item.review != nil && item.canSelect && pin != item.pin }
    var change: String? {
        guard pin != applied else { return nil }
        return !selected ? "待移除" : applied == nil ? "待添加" : "待更新"
    }

    var warning: String? {
        if !item.canSelect { return "不可用 · \(item.status)" }
        if stale { return "范围已变更" }
        if needsReview { return "需核实只读" }
        if !missing.isEmpty { return "缺少 \(missing.joined(separator: "、"))" }
        return failedCheck ? "正式核对未通过" : nil
    }

    func matches(_ filter: SharingFilter) -> Bool {
        switch filter {
        case .all: return true
        case .available: return item.canSelect && !stale && !needsReview && missing.isEmpty && !failedCheck
        case .abnormal: return !item.canSelect || stale || !missing.isEmpty || failedCheck
        case .manual: return needsReview
        case .dependency: return !missing.isEmpty
        case .changed: return change != nil
        }
    }

    func matches(_ text: String) -> Bool {
        text.isEmpty || [item.key, item.name, item.source, item.pluginId, item.status, item.method, change, warning,
                         needsReview ? "单独确认" : nil, stale && item.canSelect ? "重新确认" : nil,
                         visible ? "线程可见" : nil].contains { $0?.localizedCaseInsensitiveContains(text) == true }
    }
}

struct SharingGroup: Identifiable {
    let id: String
    let total: Int
    let selectedCount: Int
    let plugin: String?
    let commonFailure: String?
    let rows: [SharingRow]

    func targets(_ action: SharingBatch.Action) -> [SharingRow] {
        rows.filter { row in
            switch action {
            case .add: return !row.selected && row.item.canSelectInBulk
            case .remove: return row.selected
            case .renew: return row.stale && row.item.canSelectInBulk
            }
        }
    }
}

struct SharingCatalog {
    let sources: [String]
    let groups: [SharingGroup]
    let selectedCount: Int
    let filters: [SharingFilter]
    let counts: [SharingFilter: Int]
    let unavailableReasons: [String]

    init(kind: SharingKind, items: [SharingItem], draft: JSONValue?, applied: JSONValue?,
         missing: [String: [String]], access: MemberAccess?, query: SharingQuery) {
        let pins = kind.selections(draft)
        let original = kind.selections(applied)
        let unavailable = access?.failedKeys(kind, applied: applied) ?? []
        let visible = Set((kind == .tools ? access?.tools : access?.skills) ?? [])
        let calls = Dictionary((kind == .tools ? access?.calls ?? [] : []).map { ($0.key, $0) },
                               uniquingKeysWith: { first, _ in first })
        let all = Dictionary(grouping: items, by: \.source)
        sources = all.keys.sorted()
        if !items.isEmpty && items.allSatisfy({ !$0.canSelect }) {
            unavailableReasons = sources.flatMap { source in
                let reasons = Dictionary(grouping: all[source] ?? [], by: \.status)
                return reasons.keys.sorted().map { "\(source) · \(reasons[$0]?.count ?? 0) 项 · \($0)" }
            }
        } else {
            unavailableReasons = []
        }
        let text = query.search.trimmingCharacters(in: .whitespacesAndNewlines)
        let filters: [SharingFilter] = [.all, .available, .abnormal, kind == .tools ? .manual : .dependency, .changed]
        self.filters = filters
        var counts: [SharingFilter: Int] = [:]
        var selected = 0
        var groups: [SharingGroup] = []
        for source in sources where query.source.isEmpty || source == query.source {
            guard let entries = all[source], let first = entries.first else { continue }
            var rows: [SharingRow] = []
            for item in entries {
                let row = SharingRow(item: item, pin: pins[item.key], applied: original[item.key],
                                     missing: missing[item.id] ?? [], failedCheck: unavailable.contains(item.key),
                                     visible: visible.contains(item.key), lastCall: calls[item.key])
                guard row.matches(text) else { continue }
                if row.selected { selected += 1 }
                guard !query.selectedOnly || row.selected else { continue }
                for filter in filters where row.matches(filter) { counts[filter, default: 0] += 1 }
                if row.matches(query.filter) { rows.append(row) }
            }
            guard !rows.isEmpty else { continue }
            let samePlugin = entries.allSatisfy { $0.pluginId == first.pluginId }
            let failed = entries.count > 1 && samePlugin && entries.allSatisfy {
                !$0.canSelect && $0.status == first.status
            }
            groups.append(SharingGroup(id: source, total: entries.count,
                selectedCount: entries.filter { pins[$0.key] != nil }.count,
                plugin: samePlugin ? first.pluginId : nil, commonFailure: failed ? first.status : nil, rows: rows))
        }
        self.groups = groups
        self.counts = counts
        selectedCount = selected
    }
}

/// The confirmation sheet and the write use the exact same candidates, even for offscreen rows.
struct SharingBatch: Identifiable {
    enum Action: String { case add = "添加", remove = "从草稿移除", renew = "重新确认" }
    let id = UUID()
    let generation: Int
    let action: Action
    let source: String
    let matched: Int
    let targets: [SharingRow]
    let skippedSummary: String

    init(_ action: Action, group: SharingGroup, generation: Int) {
        self.generation = generation
        self.action = action
        source = group.id
        matched = group.rows.count
        targets = group.targets(action)
        let candidates = group.rows.filter { action != .remove && $0.selected == (action == .renew) }
        let reviews = candidates.filter(\.needsReview).count
        let unavailable = candidates.filter { !$0.item.canSelect }.count
        var reasons: [String] = []
        if action == .add && matched > candidates.count { reasons.append("\(matched - candidates.count) 项已选") }
        if reviews > 0 { reasons.append("\(reviews) 项需单独确认") }
        if unavailable > 0 { reasons.append("\(unavailable) 项不可用") }
        skippedSummary = reasons.joined(separator: " · ")
    }
}

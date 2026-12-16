import SwiftUI

// Reads are local to the card. Loading a catalog must never overwrite a draft.
private struct ConsoleReadCard<Value: Decodable & Sendable, Content: View>: View {
    @ObservedObject var store: BridgeStore
    let command: String
    let action: String
    var controlsFirst = false
    var automatic = true
    var keepLastResult = false
    @ViewBuilder let content: (Value?) -> Content
    @State private var result: Value?
    @State private var loading = false
    @State private var error: String?
    @State private var refresh = 0
    private var catalogVersion: String {
        command == "modelCatalog" ? store.snapshot?.service.runtime.codexRuntime?.actualCliVersion ?? "" : ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !controlsFirst { content(result) }
            HStack {
                if loading {
                    ProgressView().controlSize(.small)
                    Text("正在读取…").foregroundStyle(AppPalette.slate)
                } else if let error {
                    Text(error).foregroundStyle(AppPalette.amber).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button { refresh += 1 } label: { Label(action, systemImage: "arrow.clockwise") }
                    .disabled(loading || store.snapshot == nil || store.isBusy)
            }
            .font(.caption)
            if controlsFirst { content(result) }
        }
        .task(id: "\(store.revision)-\(refresh)-\(catalogVersion)") {
            error = nil
            #if BRIDGE_PREVIEW
            let shouldRead = true
            #else
            let shouldRead = automatic || refresh > 0
            #endif
            guard store.snapshot != nil, shouldRead else {
                result = nil
                loading = false
                return
            }
            if !keepLastResult { result = nil }
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            do {
                let next = try await store.readConsole(command, as: Value.self)
                if !Task.isCancelled { result = next }
            }
            catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
}

struct ModelSettingsCard: View {
    @ObservedObject var store: BridgeStore

    var body: some View {
        SectionCard(title: "模型与推理", subtitle: "所有人的私聊使用同一套设置。") {
            ConsoleReadCard(store: store, command: "modelCatalog", action: "刷新模型") { (models: [ConsoleModel]?) in
                Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 12) {
                    GridRow {
                        Text("默认模型")
                        Text("推理强度")
                        Text("速度档位")
                    }
                    .font(.caption.weight(.medium)).foregroundStyle(AppPalette.slate)
                    modelRow(models ?? [])
                }
                let model = store.stringValue(["members", "model"])
                if let models, !model.isEmpty, !models.contains(where: { $0.matches(model) }) {
                    Text("当前模型未列入可用清单，请刷新或重新选择。\n" + model)
                        .font(.caption).foregroundStyle(AppPalette.amber).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Text("模型和档位来自本机 Codex。切换模型时保留兼容的推理强度。已选快速档在新模型上不可用时会改为标准。")
                .font(.caption).foregroundStyle(AppPalette.slate).fixedSize(horizontal: false, vertical: true)
            Text("应用后，速度从企微下一轮生效。快速档用量更多。")
                .font(.caption).foregroundStyle(AppPalette.slate).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func modelRow(_ models: [ConsoleModel]) -> some View {
        let raw = store.stringValue(["members", "model"])
        let selected = models.first { $0.matches(raw) }
        let effort = store.stringValue(["members", "reasoningEffort"])
        let tier = store.stringValue(["members", "serviceTier"])
        let efforts = selected?.efforts ?? []
        let current = selected?.id ?? raw
        return GridRow {
            Picker("企微私聊默认模型", selection: Binding(get: { current }, set: { id in
                if id.isEmpty { store.selectModel(nil) }
                else if let choice = models.first(where: { $0.id == id }) { store.selectModel(choice) }
            })) {
                Text("跟随 Codex 默认").tag("")
                if !raw.isEmpty && selected == nil { Text(raw + (models.isEmpty ? "" : "（未列出）")).tag(raw) }
                ForEach(models) { model in
                    Text((model.name.isEmpty ? model.id : model.name) + (model.isDefault ? " · 默认" : "")).tag(model.id)
                }
            }
            .labelsHidden().frame(minWidth: 110, idealWidth: 155, maxWidth: .infinity, alignment: .leading)
            .help(current.isEmpty ? "跟随 Codex 默认" : current).disabled(models.isEmpty)
            Picker("企微私聊推理强度", selection: Binding(get: { effort }, set: { next in
                if let selected { store.selectEffort(next, model: selected) }
            })) {
                Text("默认").tag("")
                if !effort.isEmpty && !efforts.contains(effort) { Text(effortLabel(effort) + (selected == nil ? "" : "（不支持）")).tag(effort) }
                ForEach(efforts, id: \.self) { entry in Text(effortLabel(entry)).tag(entry) }
            }
            .labelsHidden().frame(minWidth: 82, idealWidth: 126, maxWidth: 126).disabled(selected == nil)
            Picker("企微私聊速度档位", selection: Binding(get: { tier }, set: { next in
                store.selectServiceTier(next, model: selected)
            })) {
                Text("跟随 Codex").tag("")
                Text("标准").tag("default")
                if selected?.fastTier != nil {
                    Text("快速").tag("priority")
                } else if tier == "priority" {
                    Text(models.isEmpty || selected?.serviceTiers == nil ? "快速（待核对）" : "快速（不可用）")
                        .tag("priority").disabled(true)
                }
            }
            .labelsHidden().frame(minWidth: 100, idealWidth: 126, maxWidth: 126)
            .help(selected?.fastTier?.description ?? "刷新模型可查看快速档；支持情况由所选模型决定。")
        }
    }

    private func effortLabel(_ key: String) -> String {
        ["none": "无", "minimal": "最低", "low": "低", "medium": "中", "high": "高",
         "xhigh": "极高", "ultra": "超高", "max": "最高", "persistent": "持续"][key].map { "\($0) · \(key)" } ?? key
    }
}

struct MemberMetricsCard: View {
    @ObservedObject var store: BridgeStore
    var body: some View {
        SectionCard(title: "对话统计", subtitle: "提问、追问和补充合计一次对话。耗时含准备和等待补充，不含排队。", accent: AppPalette.teal) {
            ConsoleReadCard(store: store, command: "memberMetrics", action: "刷新统计", keepLastResult: true) { (stats: MemberMetrics?) in
                if let stats {
                    MemberTaskMetrics(stats: stats)
                }
            }
        }
    }
}

struct MemberTaskMetrics: View {
    let stats: MemberMetrics

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 9) { metrics }
                LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 9) { metrics }
            }
            MemberTokenUsageSection(usage: stats.usage)
        }
    }

    private var metrics: some View {
        Group {
            MetricCard(label: "已结束", value: stats.completed.formatted(), detail: "不含取消", icon: "checkmark.circle", tint: AppPalette.blue)
            MetricCard(label: "平均耗时", value: stats.averageSeconds.map { String(format: "%.1f 秒", $0) } ?? "—", detail: "含等待回答", icon: "clock", tint: AppPalette.teal)
            MetricCard(label: "执行失败", value: stats.failed.formatted(), detail: "包含超时", icon: "exclamationmark.circle", tint: AppPalette.red)
            MetricCard(label: "其中超时", value: stats.timedOut.formatted(), detail: "回复超时", icon: "timer", tint: AppPalette.amber)
        }
        .frame(minWidth: 142)
    }
}

struct MemberTokenUsageSection: View {
    let usage: MemberMetrics.Usage?
    @State private var isShowingPeople = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Token 用量")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(AppPalette.navy)
                .accessibilityAddTraits(.isHeader)

            if let usage, !usage.users.isEmpty {
                summary(usage)
                VStack(alignment: .leading, spacing: 0) {
                    FullWidthActionRow {
                        isShowingPeople.toggle()
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(AppPalette.slate)
                                .rotationEffect(.degrees(isShowingPeople ? 90 : 0))
                                .accessibilityHidden(true)
                            Text("按人员查看（\(usage.users.count.formatted())）")
                        }
                        .padding(.horizontal, 8)
                    }
                    .accessibilityValue(isShowingPeople ? "已展开" : "已折叠")

                    if isShowingPeople {
                        MemberTokenUsageRows(users: usage.users).padding(.top, 8)
                    }
                }
                .font(.callout)
            } else {
                Text(usage == nil ? "当前 Bridge 尚未提供 token 用量统计。" : "暂无已采集的 token 用量。")
                    .font(.callout)
                    .foregroundStyle(AppPalette.slate)
            }
            if let incomplete = usage?.incompleteTurnCount, incomplete > 0 {
                Label("有 \(incomplete.formatted()) 个回合的用量未完整采集", systemImage: "info.circle")
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 10))
    }

    private func summary(_ usage: MemberMetrics.Usage) -> some View {
        let total = usage.users.reduce(0) { $0 + $1.totalTokens }
        let input = usage.users.reduce(0) { $0 + $1.inputTokens }
        let output = usage.users.reduce(0) { $0 + $1.outputTokens }
        let cached = usage.users.reduce(0) { $0 + $1.cachedInputTokens }
        let turns = usage.users.reduce(0) { $0 + $1.turnCount }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 20) {
                UsageFigure(label: "总 token", value: total.formatted(), detail: "输入 \(input.formatted()) · 输出 \(output.formatted())")
                UsageFigure(label: "缓存命中率", value: cachePercentage(cached: cached, input: input), detail: "缓存输入 \(cached.formatted())")
                    .help("缓存输入 token 除以总输入 token")
            }
            let firstRecord = usage.recordedSince.map { " · 最早记录 \(BridgeDateTimeFormat.localShort($0))" } ?? ""
            Text("已采集 \(turns.formatted()) 个回合\(firstRecord)")
                .font(.caption)
                .foregroundStyle(AppPalette.slate)
        }
    }
}

struct MemberTokenUsageRows: View {
    let users: [MemberMetrics.Usage.User]

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("企微成员").frame(maxWidth: .infinity, alignment: .leading)
                Text("总 token").frame(width: 128, alignment: .trailing)
                Text("缓存命中率").frame(width: 128, alignment: .trailing)
            }
            .font(.caption)
            .foregroundStyle(AppPalette.slate)
            .accessibilityHidden(true)
            .padding(.bottom, 6)
            ForEach(users) { user in
                Divider()
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 3) {
                        let label = user.displayLabel
                        Text(label)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(AppPalette.navy)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                            .help(label)
                        if label != user.senderId {
                            Text(user.senderId)
                                .font(.caption)
                                .foregroundStyle(AppPalette.slate)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                                .help(user.senderId)
                                .accessibilityLabel("企微 UserID \(user.senderId)")
                        }
                        Text("\(user.taskCount.formatted()) 次对话 · \(user.turnCount.formatted()) 个回合")
                            .font(.caption).foregroundStyle(AppPalette.slate)
                        if let incomplete = user.incompleteTurnCount, incomplete > 0 {
                            Text("\(incomplete.formatted()) 个回合用量未完整采集")
                                .font(.caption).foregroundStyle(AppPalette.slate)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Text(user.totalTokens, format: .number)
                        .font(.callout.weight(.medium).monospacedDigit())
                        .foregroundStyle(AppPalette.navy)
                        .frame(width: 128, alignment: .trailing)
                        .accessibilityLabel("总 token")
                        .accessibilityValue(user.totalTokens.formatted())
                    Text(cachePercentage(cached: user.cachedInputTokens, input: user.inputTokens))
                        .font(.callout.weight(.medium).monospacedDigit())
                        .foregroundStyle(AppPalette.navy)
                        .frame(width: 128, alignment: .trailing)
                        .accessibilityLabel("缓存命中率")
                        .accessibilityValue(user.inputTokens > 0 ? cachePercentage(cached: user.cachedInputTokens, input: user.inputTokens) : "不适用")
                }
                .padding(.vertical, 8)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct UsageFigure: View {
    let label: String
    let value: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(AppPalette.slate)
            Text(value)
                .font(.system(.title2, design: .rounded, weight: .semibold).monospacedDigit())
                .foregroundStyle(AppPalette.navy)
            Text(detail)
                .font(.caption)
                .foregroundStyle(AppPalette.slate)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private func cachePercentage(cached: Int, input: Int) -> String {
    guard input > 0 else { return "—" }
    return (Double(cached) / Double(input)).formatted(.percent.precision(.fractionLength(0...2)))
}

struct CodexQuotaCard: View {
    @ObservedObject var store: BridgeStore

    var body: some View {
        SectionCard(title: "Codex 账户额度", subtitle: "企微机器人与本机 Codex 共用当前账号的额度。", accent: AppPalette.blue) {
            ConsoleReadCard(store: store, command: "codexQuota", action: "刷新额度", automatic: false, keepLastResult: true) { (quota: CodexQuota?) in
                if let quota {
                    CodexQuotaWindows(quota: quota)
                } else {
                    Text("刷新后查看剩余额度和重置时间。")
                        .font(.callout)
                        .foregroundStyle(AppPalette.slate)
                }
            }
            .id(store.revision)
        }
    }
}

struct CodexQuotaWindows: View {
    let quota: CodexQuota

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if quota.windows.isEmpty {
                Text("当前账号未返回额度窗口。")
                    .font(.callout)
                    .foregroundStyle(AppPalette.slate)
            } else {
                let column = quota.windows.count == 1 ? GridItem(.flexible()) : GridItem(.adaptive(minimum: 236), spacing: 10)
                LazyVGrid(columns: [column], spacing: 10) {
                    ForEach(quota.windows) { window in
                        CodexQuotaWindowRow(window: window)
                    }
                }
            }
            Text("上次读取 \(BridgeDateTimeFormat.localShort(quota.fetchedAt))")
                .font(.caption)
                .foregroundStyle(AppPalette.slate)
        }
    }
}

private struct CodexQuotaWindowRow: View {
    let window: CodexQuota.Window

    var body: some View {
        let remaining = (window.remainingPercent / 100).formatted(.percent.precision(.fractionLength(0...1)))
        let title = window.limitId == "codex" ? window.title : "\(window.limitName ?? window.limitId) · \(window.title)"
        let reset = window.resetsAt.map { BridgeDateTimeFormat.localShort(Date(timeIntervalSince1970: $0)) } ?? "未提供"

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(AppPalette.navy)
                Spacer()
                Text("剩余 \(remaining)")
                    .font(.system(.headline, design: .rounded, weight: .semibold).monospacedDigit())
                    .foregroundStyle(window.remainingPercent == 0 ? AppPalette.amber : AppPalette.navy)
                    .fixedSize()
            }
            GeometryReader { geometry in
                Capsule()
                    .fill(AppPalette.line)
                    .overlay(alignment: .leading) {
                        Capsule()
                            .fill(AppPalette.teal)
                            .frame(width: geometry.size.width * window.remainingPercent / 100)
                    }
            }
            .frame(height: 5)
            .accessibilityHidden(true)
            Label("重置时间 \(reset)", systemImage: "clock")
                .font(.caption)
                .foregroundStyle(AppPalette.slate)
        }
        .padding(12)
        .background(AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 10))
        .accessibilityElement(children: .combine)
    }
}

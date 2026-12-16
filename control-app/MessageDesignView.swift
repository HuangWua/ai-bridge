import SwiftUI

enum MessageDesignTab: String, CaseIterable, Identifiable {
    case content = "效果预览"
    case inputBatch = "输入与等待"
    case output = "回复与长文"
    case delivery = "文件发送"

    var id: String { rawValue }
}

struct MessageDesignView: View {
    @ObservedObject var store: BridgeStore
    let onOpenExecutionLimits: () -> Void
    @Binding var selectedTab: MessageDesignTab
    @State private var confirmReset = false
    @State private var confirmApply = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                PageHeader(title: "对话与交付", subtitle: "在最新消息下继续回复，文件逐份发送。")
                Spacer()
                StatusBadge(text: "私聊 · 流式回复", tone: .blue)
            }
            .padding(.horizontal, 24).padding(.vertical, 16)
            Picker("对话设置分类", selection: $selectedTab) {
                ForEach(MessageDesignTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            .frame(maxWidth: 540)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 24).padding(.bottom, 14)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    switch selectedTab {
                    case .content:
                        DialoguePreview(proactive: store.boolValue(["wecom", "proactiveSend"]))
                    case .inputBatch:
                        MessageSettingsPane { InputBatchSettingsPanel(store: store) }
                    case .output:
                        ResponseSettings(store: store)
                    case .delivery:
                        FileDeliverySettings(store: store, openLimits: onOpenExecutionLimits)
                    }
                }
                .padding(.horizontal, 24).padding(.bottom, 16)
            }
            .id(selectedTab)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    applicationCopy.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 12)
                    applicationActions
                }
                VStack(alignment: .leading, spacing: 9) {
                    applicationCopy
                    applicationActions.frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
            .padding(.horizontal, 24).padding(.vertical, 12)
            .background(.regularMaterial)
            .overlay(alignment: .top) { Divider() }
        }
        .background(AppPalette.canvas)
        .confirmationDialog("撤销本页修改？", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("撤销修改", role: .destructive) { store.resetMessageDesignDraft() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("其他页面的草稿会保留。")
        }
        .confirmationDialog("应用对话与交付设置？", isPresented: $confirmApply, titleVisibility: .visible) {
            Button("确认应用") { Task { await store.applyMessageDesignChanges() } }
                .disabled(!store.canApplyMessageDesign || store.preview?.changes.isEmpty != false)
            Button("取消", role: .cancel) {}
        } message: {
            Text(applyConfirmationText)
        }
    }

    private var applicationCopy: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(store.hasChanges ? "\(store.draftChangeCount) 项待应用" : "设置与配置一致")
                .font(.headline).foregroundStyle(store.hasChanges ? AppPalette.amber : AppPalette.navy)
            Text(applicationDetail).font(.caption).foregroundStyle(AppPalette.slate)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var applicationActions: some View {
        HStack(spacing: 10) {
            Button("撤销修改") { confirmReset = true }
                .disabled(store.messageDesignChangeCount <= 0 || store.isBusy)
            Button("预览并应用") {
                Task {
                    await store.previewChanges()
                    if store.canApplyMessageDesign && store.preview?.changes.isEmpty == false {
                        confirmApply = true
                    }
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(AppPalette.blue)
            .disabled(!store.canApplyMessageDesign)
        }
    }

    private var applicationDetail: String {
        if store.draftConflict { return "正式配置已变化，请同步后核对草稿。" }
        if let issue = store.inputBatchConfigurationIssues.first { return issue.message }
        if let issue = store.messageOutputConfigurationIssues.first { return issue.message }
        if store.nonMessageDesignChangeCount > 0 { return "含其他页面草稿，请到“变更与回滚”统一处理。" }
        if store.hasChanges && store.snapshot?.canApply != true { return "暂时无法应用，请查看维护状态。草稿已保留。" }
        if store.hasChanges { return "预览差异并确认后才会应用。正在运行的服务将重启。" }
        return "效果预览使用合成样例，不会发消息或调用模型。"
    }

    private var applyConfirmationText: String {
        guard let preview = store.preview else { return "请重新预览。" }
        let lines = ConfigChangePresenter.presentations(for: preview.changes, candidate: preview.candidate)
            .map { "\($0.title)　\($0.beforeText) → \($0.afterText)" }
        return (lines + (preview.configurationWarnings ?? []) + ["确认后应用新配置。正在运行的服务将重启。"]).joined(separator: "\n")
    }
}

private struct ResponseSettings: View {
    @ObservedObject var store: BridgeStore

    private var inlineBytes: Binding<Int> {
        Binding(get: { store.intValue(["wecom", "inlineMaxBytes"], fallback: 20_480) },
                set: { store.setInt(["wecom", "inlineMaxBytes"], value: $0) })
    }

    private var seconds: Binding<Int> {
        Binding(get: { store.intValue(["wecom", "streamMaxLifetimeMs"], fallback: 300_000) / 1_000 },
                set: { store.setInt(["wecom", "streamMaxLifetimeMs"], value: $0 * 1_000) })
    }

    var body: some View {
        let output = store.snapshot?.service.runtime.messageOutput
        VStack(alignment: .leading, spacing: 14) {
            SectionCard(title: "长正文转 Markdown", subtitle: "按完整消息的 UTF-8 字节计算，包括排版和文件提示。") {
                values(active: output?.activeInlineMaxBytes.map { "\($0.formatted()) B" },
                       configured: output.map { "\($0.inlineMaxBytes.formatted()) B" },
                       reset: "恢复 20,480 B", disabled: inlineBytes.wrappedValue == 20_480) { inlineBytes.wrappedValue = 20_480 }
                MessageNumericRow(title: "长正文阈值", value: inlineBytes, range: 4_096...20_480, step: 512, suffix: "B",
                                  validationMessage: store.messageOutputValidationMessage(for: .inlineLimit))
                InlineNotice(icon: "doc.text", text: "可设 4,096–20,480 B。等于阈值仍在聊天中显示。超过时保留摘要，另发 result.md 全文。", tone: .blue)
            }
            SectionCard(title: "流式收口时间", subtitle: "单条回复可以持续 60–570 秒，默认 5 分钟。", accent: AppPalette.teal) {
                values(active: output?.activeStreamMaxLifetimeMs.map(formattedMessageDuration),
                       configured: output.map { formattedMessageDuration($0.streamMaxLifetimeMs) },
                       reset: "恢复 5 分钟", disabled: seconds.wrappedValue == 300) { seconds.wrappedValue = 300 }
                MessageNumericRow(title: "单条回复时长", value: seconds, range: 60...570, step: 15, suffix: "秒",
                                  validationMessage: store.messageOutputValidationMessage(for: .streamWindow))
                Text("企微回调更早到期时提前收口。机器人仍会继续处理。用户补充后，在最新消息下回复。")
                    .font(.callout).foregroundStyle(AppPalette.slate).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private func values(active: String?, configured: String?, reset: String, disabled: Bool,
                        restore: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            StatusBadge(text: active.map { "服务生效 \($0)" } ?? "服务生效值待确认",
                        tone: active == nil ? .warning : .success)
            StatusBadge(text: configured.map { "配置 \($0)" } ?? "配置待同步", tone: .neutral)
            Spacer()
            Button(reset, action: restore).disabled(disabled)
        }
    }
}

private struct FileDeliverySettings: View {
    @ObservedObject var store: BridgeStore
    let openLimits: () -> Void

    private var seconds: Binding<Int> {
        Binding(get: { store.intValue(["wecom", "fileAckTimeoutMs"], fallback: 30_000) / 1_000 },
                set: { store.setInt(["wecom", "fileAckTimeoutMs"], value: $0 * 1_000) })
    }

    var body: some View {
        let output = store.snapshot?.service.runtime.messageOutput
        let active = output?.activeFileAckTimeoutMs
        VStack(alignment: .leading, spacing: 14) {
            SectionCard(title: "文件回执等待", subtitle: "从发出上传请求或文件消息开始计时。每次最多等待 5–120 秒，默认 30 秒。") {
                HStack(spacing: 10) {
                    StatusBadge(text: active.map { "服务生效 \($0 / 1000) 秒" } ?? "服务生效值待确认",
                                tone: active == nil ? .warning : .success)
                    StatusBadge(text: output.map { "配置 \($0.fileAckTimeoutMs / 1000) 秒" } ?? "配置待同步", tone: .neutral)
                    Spacer()
                    Button("恢复 30 秒") { seconds.wrappedValue = 30 }.disabled(seconds.wrappedValue == 30)
                }
                MessageNumericRow(title: "草稿等待时间", value: seconds, range: 5...120, step: 1, suffix: "秒",
                                  validationMessage: store.messageOutputValidationMessage(for: .fileAcknowledgement))
                InlineNotice(icon: "doc.on.doc", text: "文件独立交付。确认上传超时且未发出时，先发其他文件，再尝试一次。消息回执不明时保留原件，等用户核对。", tone: .blue)
            }

            SectionCard(title: "回复窗口结束后", subtitle: "回调结束后仍可继续处理。窗口时长可在“回复与长文”调整。", accent: AppPalette.teal) {
                MessageToggleRow(title: "允许主动通知原私聊",
                    detail: "关闭后可回复“查看进度”获取追问，或用“查看结果”“补发 Excel”领取成品。",
                    isOn: Binding(get: { store.boolValue(["wecom", "proactiveSend"]) },
                                  set: { store.setBool(["wecom", "proactiveSend"], value: $0) }))
                HStack {
                    Text("企微确认发送后，仍需在客户端核实收件。")
                        .font(.callout).foregroundStyle(AppPalette.slate)
                    Spacer()
                    Button("查看单次对话时限…", action: openLimits)
                }
            }
        }
    }
}
struct ConversationSamples: Decodable {
    struct Step: Decodable, Identifiable {
        let id, role, text, note: String
    }

    struct Sample: Decodable, Identifiable {
        let id, name: String
        let steps: [Step]

        func visible(through step: Int) -> [Step] {
            var messages = [Step]()
            for item in steps.prefix(step + 1) {
                if let index = messages.firstIndex(where: { $0.id == item.id }) { messages[index] = item }
                else { messages.append(item) }
            }
            return messages
        }
    }

    let passive, proactive: [Sample]
    static let bundled: ConversationSamples? = {
        guard let url = Bundle.main.url(forResource: "ConversationSamples", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ConversationSamples.self, from: data)
    }()
}

private struct DialoguePreview: View {
    let proactive: Bool
    @State private var selection = "supplement"

    var body: some View {
        let source = ConversationSamples.bundled
        let samples = (proactive ? source?.proactive : source?.passive) ?? []
        if let sample = samples.first(where: { $0.id == selection }), !sample.steps.isEmpty {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    Picker("场景", selection: $selection) {
                        ForEach(samples) { example in Text(example.name).tag(example.id) }
                    }
                    .frame(maxWidth: 250)
                    Spacer()
                    StatusBadge(text: proactive ? "草稿 · 可主动通知" : "草稿 · 被动回复", tone: .neutral)
                }
                DialoguePlayback(sample: sample).id(sample.id + String(proactive))
            }
        } else {
            InlineNotice(icon: "exclamationmark.triangle", text: "未能读取随应用提供的合成样例。", tone: .warning)
        }
    }
}

private struct DialoguePlayback: View {
    let sample: ConversationSamples.Sample
    @State private var step: Int?
    @State private var playing = false
    private var last: Int { sample.steps.count - 1 }
    private var current: Int { min(step ?? last, last) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Text("合成私聊").font(.headline).foregroundStyle(AppPalette.navy)
                Text("\(current + 1) / \(sample.steps.count)").font(.caption.monospacedDigit()).foregroundStyle(AppPalette.slate)
                Spacer()
                Button("上一步") { playing = false; step = max(0, current - 1) }.disabled(current == 0)
                Button(playing ? "暂停" : current == last ? "重播" : "播放", action: togglePlayback)
                    .buttonStyle(.borderedProminent)
                Button("下一步") { playing = false; step = min(last, current + 1) }.disabled(current == last)
            }
            .padding(.horizontal, 16).padding(.top, 14)
            ProgressView(value: Double(current + 1), total: Double(sample.steps.count))
                .accessibilityLabel("预览进度").padding(.horizontal, 16)
            ForEach(sample.visible(through: current)) { entry in
                DialogueBubble(entry: entry)
            }
            .padding(.horizontal, 16)
            Divider()
            Label(sample.steps[current].note, systemImage: "info.circle")
                .font(.callout).foregroundStyle(AppPalette.slate).padding(.horizontal, 16).padding(.bottom, 14)
        }
        .background(AppPalette.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(AppPalette.line))
        .task(id: playing) {
            while playing && current < last {
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                if !Task.isCancelled && playing { step = min(last, current + 1) }
            }
            if !Task.isCancelled { playing = false }
        }
    }

    private func togglePlayback() {
        if !playing && current == last { step = 0 }
        playing.toggle()
    }
}

private struct DialogueBubble: View {
    let entry: ConversationSamples.Step
    private var mine: Bool { entry.role == "user" }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if mine { Spacer(minLength: 34) }
            if !mine {
                Image(systemName: entry.role == "file" ? "doc.fill" : "bubble.left.fill")
                    .foregroundStyle(AppPalette.teal)
                    .frame(width: 24, height: 30)
                    .accessibilityHidden(true)
            }
            Text(verbatim: entry.text)
                .font(.body).foregroundStyle(AppPalette.navy)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13).padding(.vertical, 9)
                .background(mine ? AppPalette.blueSoft : AppPalette.rowSurface, in: RoundedRectangle(cornerRadius: 10))
            if !mine { Spacer(minLength: 34) }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel((mine ? "用户，" : entry.role == "file" ? "文件，" : "助手，") + entry.text)
    }
}

func formattedMessageDuration(_ milliseconds: Int) -> String {
    if milliseconds == 0 { return "关闭" }
    if milliseconds < 1_000 { return "\(milliseconds) 毫秒" }
    if !milliseconds.isMultiple(of: 1_000) { return "\(Double(milliseconds) / 1_000) 秒" }
    let totalSeconds = max(0, milliseconds / 1_000)
    let hours = totalSeconds / 3_600
    let minutes = (totalSeconds % 3_600) / 60
    let seconds = totalSeconds % 60
    if hours > 0 {
        return minutes > 0 ? "\(hours) 小时 \(minutes) 分钟" : "\(hours) 小时"
    }
    if minutes > 0 {
        return seconds > 0 ? "\(minutes) 分 \(seconds) 秒" : "\(minutes) 分钟"
    }
    return "\(seconds) 秒"
}

private struct InputBatchSettingsPanel: View {
    @ObservedObject var store: BridgeStore

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MessageSettingsSection(
                title: "输入合并",
                subtitle: "把同一会话中连续发来的消息合在一起回复。"
            ) {
                MessageToggleRow(
                    title: "启用输入合并",
                    detail: "关闭后立即提交。修改仅影响新收到的输入。",
                    isOn: binding(["inputBatch", "enabled"])
                )
                MessageContextNote(
                    icon: store.boolValue(["inputBatch", "enabled"]) ? "timer" : "bolt.horizontal.circle",
                    text: store.boolValue(["inputBatch", "enabled"])
                        ? "普通文字会短暂等待补充。/run 和 /input send 仍立即提交。"
                        : "普通文字会立即提交。",
                    tone: store.boolValue(["inputBatch", "enabled"]) ? .blue : .neutral
                )
                .padding(.top, 8)
            }

            MessageSectionDivider()

            MessageSettingsSection(title: "等待用户补充", subtitle: "等待时释放执行名额，过期后用户可明确回复“继续”。") {
                MessageDurationRow(title: "追问有效期", value: intBinding(["limits", "followUpTtlMs"], fallback: 86_400_000),
                                   range: 60_000...604_800_000, step: 3_600_000,
                                   validationMessage: store.messageOutputValidationMessage(for: .followUp))
            }
            MessageSectionDivider()
            MessageSettingsSection(
                title: "收集窗口",
                subtitle: "每条新输入只重置静默等待。最长收集从第一条开始计算，永不延后。"
            ) {
                MessageDurationRow(
                    title: "静默等待",
                    value: intBinding(["inputBatch", "quietWindowMs"], fallback: 2_000),
                    range: 1_000...10_000,
                    step: 500,
                    validationMessage: store.inputBatchValidationMessage(for: .quietWindow)
                )
                MessageDurationRow(
                    title: "最长收集",
                    value: intBinding(["inputBatch", "hardWindowMs"], fallback: 20_000),
                    range: 5_000...60_000,
                    step: 1_000,
                    validationMessage: store.inputBatchValidationMessage(for: .hardWindow)
                )
                Text("推荐静默 2 秒、最长 20 秒。静默等待必须短于最长收集时间。")
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }

            MessageSectionDivider()

            MessageSettingsSection(
                title: "附件与容量",
                subtitle: "到达收集时间时，仍会等待已经收到的附件处理完毕。失败时会提醒用户。"
            ) {
                MessageDurationRow(
                    title: "附件处理等待",
                    value: intBinding(["inputBatch", "mediaWaitMs"], fallback: 30_000),
                    range: 1_000...120_000,
                    step: 1_000,
                    validationMessage: store.inputBatchValidationMessage(for: .mediaWait)
                )
                MessageNumericRow(
                    title: "最大消息数",
                    value: intBinding(["inputBatch", "maxItems"], fallback: 20),
                    range: 2...50,
                    step: 1,
                    suffix: "条",
                    validationMessage: store.inputBatchValidationMessage(for: .maxItems)
                )
                MessageContextNote(
                    icon: "paperclip",
                    text: "只发附件时会先保存，等用户说明处理要求再开始。",
                    tone: .neutral
                )
                .padding(.top, 8)
            }

            MessageSectionDivider()
            MessageSettingsSection(title: "提问文字", subtitle: "合并后的提问和追问回答都受此限制。") {
                MessageNumericRow(title: "提问文字上限", value: intBinding(["limits", "maxPromptChars"], fallback: 20_000),
                                  range: 1_000...100_000, step: 1_000, suffix: "字符")
            }
            MessageSectionDivider()
            MessageSettingsSection(title: "附件限制", subtitle: "所有私聊共用。每个文件同时受单件与整批总量限制。") {
                MessageNumericRow(title: "每次对话最多", value: intBinding(["limits", "maxAttachmentsPerTask"], fallback: 5),
                                  range: 1...20, step: 1, suffix: "个文件")
                sizeRow("单个文件", "maxAttachmentBytes", 20, 100)
                sizeRow("附件总量", "maxTotalAttachmentBytes", 50, 500)
                MessageNumericRow(title: "解析文字上限", value: intBinding(["limits", "extractedTextChars"], fallback: 120_000),
                                  range: 1_000...1_000_000, step: 1_000, suffix: "字符")
            }

            if !store.inputBatchConfigurationIssues.isEmpty {
                MessageSectionDivider()
                MessageSettingsSection(
                    title: "需要修正",
                    subtitle: "修正这些字段后即可预览并应用。"
                ) {
                    ForEach(store.inputBatchConfigurationIssues) { issue in
                        Label(issue.message, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(AppPalette.red)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private func sizeRow(_ title: String, _ field: String, _ fallback: Int, _ maxMiB: Int) -> some View {
        let unit = 1_048_576
        let bytes = intBinding(["limits", field], fallback: fallback * unit)
        return ConsoleStepper(title, value: bytes, in: 1_024...(maxMiB * unit), step: unit) {
            HStack {
                Text(title)
                Spacer()
                Text(bytes.wrappedValue.isMultiple(of: unit) ? "\(bytes.wrappedValue / unit) MiB" : "\(bytes.wrappedValue) B")
                    .font(.caption.monospaced()).foregroundStyle(AppPalette.blue)
            }
        }.padding(.vertical, 9).overlay(alignment: .bottom) { Divider() }
    }

    private func binding(_ path: [String]) -> Binding<Bool> {
        Binding(get: { store.boolValue(path) }, set: { store.setBool(path, value: $0) })
    }

    private func intBinding(_ path: [String], fallback: Int) -> Binding<Int> {
        Binding(get: { store.intValue(path, fallback: fallback) }, set: { store.setInt(path, value: $0) })
    }
}

private struct MessageSettingsPane<Content: View>: View {
    @ViewBuilder let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        content
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .background(AppPalette.surface)
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(AppPalette.line))
            .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

private struct MessageSettingsSection<Content: View>: View {
    let title: String
    let subtitle: String
    @ViewBuilder let content: Content

    init(title: String, subtitle: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.subtitle = subtitle
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(AppPalette.navy)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(AppPalette.slate)
                    .fixedSize(horizontal: false, vertical: true)
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MessageSectionDivider: View {
    var body: some View {
        Divider().padding(.vertical, 18)
    }
}

private struct MessageToggleRow: View {
    let title: String
    let detail: String
    @Binding var isOn: Bool

    var body: some View {
        LabeledSwitchRow(
            title: title,
            detail: detail,
            tint: AppPalette.blue,
            presentation: .divided,
            isOn: $isOn
        )
    }
}

struct MessageNumericRow: View {
    let title: String
    @Binding var value: Int
    let range: ClosedRange<Int>
    let step: Int
    let suffix: String
    let validationMessage: String?

    init(
        title: String,
        value: Binding<Int>,
        range: ClosedRange<Int>,
        step: Int,
        suffix: String,
        validationMessage: String? = nil
    ) {
        self.title = title
        self._value = value
        self.range = range
        self.step = step
        self.suffix = suffix
        self.validationMessage = validationMessage
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ConsoleStepper(title, value: $value, in: range, step: step, editingUnit: suffix) {
                HStack(spacing: 12) {
                    Text(title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(AppPalette.navy)
                    Spacer()
                    Text("\(value) \(suffix)")
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(validationMessage == nil ? AppPalette.blue : AppPalette.red)
                }
            }
            if let validationMessage {
                Label(validationMessage, systemImage: "exclamationmark.circle.fill")
                    .font(.caption2)
                    .foregroundStyle(AppPalette.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 9)
        .overlay(alignment: .bottom) { Divider() }
    }
}

struct MessageDurationRow: View {
    let title: String
    @Binding var value: Int
    let range: ClosedRange<Int>
    let step: Int
    let validationMessage: String?

    init(
        title: String,
        value: Binding<Int>,
        range: ClosedRange<Int>,
        step: Int,
        validationMessage: String? = nil
    ) {
        self.title = title
        self._value = value
        self.range = range
        self.step = step
        self.validationMessage = validationMessage
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ConsoleStepper(title, value: $value, in: range, step: step) {
                HStack(spacing: 12) {
                    Text(title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(AppPalette.navy)
                    Spacer()
                    Text(formattedMessageDuration(value))
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(validationMessage == nil ? AppPalette.blue : AppPalette.red)
                }
            }
            if let validationMessage {
                Label(validationMessage, systemImage: "exclamationmark.circle.fill")
                    .font(.caption2)
                    .foregroundStyle(AppPalette.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 9)
        .overlay(alignment: .bottom) { Divider() }
    }
}

private struct MessageContextNote: View {
    let icon: String
    let text: String
    let tone: StatusBadge.Tone

    private var color: Color {
        switch tone {
        case .blue: return AppPalette.blue
        case .success: return AppPalette.teal
        case .warning: return AppPalette.amber
        case .danger: return AppPalette.red
        case .purple: return AppPalette.purple
        case .neutral: return AppPalette.slate
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(color)
            Text(text)
                .font(.caption)
                .foregroundStyle(AppPalette.slate)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(AppPalette.rowSurface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

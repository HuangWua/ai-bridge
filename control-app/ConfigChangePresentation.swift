import Foundation

enum ConfigChangeSection: String, CaseIterable, Identifiable, Sendable {
    case messageDelivery
    case sharing
    case runtime
    case maintenance
    case system
    case other

    var id: String { rawValue }

    var title: String {
        switch self {
        case .messageDelivery: return "发送与交互"
        case .sharing: return "共享范围"
        case .runtime: return "运行限制"
        case .maintenance: return "存储与诊断"
        case .system: return "系统配置"
        case .other: return "其他配置"
        }
    }

    fileprivate var order: Int {
        switch self {
        case .messageDelivery: return 1
        case .sharing: return 2
        case .runtime: return 4
        case .maintenance: return 5
        case .system: return 6
        case .other: return 7
        }
    }
}

struct ConfigChangePresentation: Identifiable, Sendable {
    let path: String
    let section: ConfigChangeSection
    let context: String
    let title: String
    let beforeText: String
    let afterText: String
    let impact: String?
    let risk: String
    let priority: Int
    let isKnownField: Bool

    var id: String { path }
}

struct ConfigChangePresentationGroup: Identifiable, Sendable {
    let section: ConfigChangeSection
    let changes: [ConfigChangePresentation]

    var id: String { section.id }
}

enum ConfigChangePresenter {
    private enum ValueStyle: Sendable {
        case automatic
        case count(String)
        case milliseconds
        case fileSeconds
        case bytes
        case serviceTier
        case sharedItem
    }

    private struct Metadata: Sendable {
        let section: ConfigChangeSection
        let context: String
        let title: String
        let style: ValueStyle
        let labels: [String: String]
        let impact: String?
        let priority: Int
        let isKnown: Bool
    }

    static func presentations(for changes: [ConfigChange], candidate: JSONValue?) -> [ConfigChangePresentation] {
        changes.map { presentation(for: $0, candidate: candidate) }
    }

    static func presentation(for change: ConfigChange, candidate: JSONValue?) -> ConfigChangePresentation {
        let components = pointerComponents(change.path)
        let metadata = metadata(for: change.path, components: components, candidate: candidate)
        return ConfigChangePresentation(
            path: change.path,
            section: metadata.section,
            context: metadata.context,
            title: metadata.title,
            beforeText: format(change.before, metadata: metadata),
            afterText: format(change.after, metadata: metadata, updating: change.before != .null),
            impact: change.shortensFileRetention ? "应用后可能立即清理到期的历史文件，回滚配置无法恢复已删除的文件。" : metadata.impact,
            risk: change.risk,
            priority: metadata.priority,
            isKnownField: metadata.isKnown
        )
    }

    static func prioritized(_ changes: [ConfigChangePresentation]) -> [ConfigChangePresentation] {
        changes.sorted {
            let leftRisk = riskOrder($0.risk)
            let rightRisk = riskOrder($1.risk)
            if leftRisk != rightRisk { return leftRisk < rightRisk }
            if $0.priority != $1.priority { return $0.priority < $1.priority }
            if $0.section.order != $1.section.order { return $0.section.order < $1.section.order }
            return $0.path.localizedStandardCompare($1.path) == .orderedAscending
        }
    }

    static func groups(for changes: [ConfigChangePresentation]) -> [ConfigChangePresentationGroup] {
        ConfigChangeSection.allCases.compactMap { section in
            let sectionChanges = changes
                .filter { $0.section == section }
                .sorted {
                    if $0.priority != $1.priority { return $0.priority < $1.priority }
                    return $0.path.localizedStandardCompare($1.path) == .orderedAscending
                }
            guard !sectionChanges.isEmpty else { return nil }
            return ConfigChangePresentationGroup(section: section, changes: sectionChanges)
        }
    }

    static func groupSummary(for changes: [ConfigChangePresentation]) -> String {
        groups(for: changes)
            .map { "\($0.section.title) \($0.changes.count)" }
            .joined(separator: " · ")
    }

    private static func metadata(for path: String, components: [String], candidate: JSONValue?) -> Metadata {
        if let exact = exactMetadata[path] { return exact }
        if components.count >= 3, components[0] == "wecom", components[1] == "trustedAttachmentHostSuffixes" {
            let position = Int(components[2]).map { " #\($0 + 1)" } ?? ""
            return dynamicMetadata(
                .messageDelivery,
                "企业微信 · 附件安全",
                "可信附件域名\(position)",
                impact: "只允许安全校验通过的公开附件域名；不会绕过地址与下载内容检查。",
                priority: 70
            )
        }
        if components.count >= 3, components[0] == "codex", components[1] == "environmentPassthrough" {
            let position = Int(components[2]).map { " #\($0 + 1)" } ?? ""
            return dynamicMetadata(
                .sharing,
                "Codex · 权限",
                "环境变量透传\(position)",
                impact: "只传递变量名称对应的运行环境值；企微凭据和系统保留变量仍被禁止。",
                priority: 3
            )
        }
        if components.starts(with: ["members", "sharing", "readOnlyRoots"]) {
            return dynamicMetadata(.sharing, "通用能力", "共享只读目录",
                impact: "所有私聊成员都能读取所选目录及其子目录，包括隐藏文件和配置文件。目录变更后重新建立对话上下文。", priority: 4)
        }
        if components.count == 4, components.starts(with: ["members", "sharing"]),
           let kind = SharingKind(rawValue: components[2]) {
            return dynamicMetadata(.sharing, kind.title, components[3], style: .sharedItem,
                impact: kind == .skills ? "技能正文与已授权文档可更新。来源、调用方式、依赖和资料范围需确认。工具权限单独选择。"
                     : "所有私聊用户可读取所选工具在来源账号下可见的数据。请确认上游已限定可共享范围。旧对话和文件不会跨范围复用。", priority: 1)
        }

        let section = inferredSection(components.first)
        let context = rootLabel(components.first)
        let title = components.last.map(humanizedSegment) ?? "配置"
        return Metadata(
            section: section,
            context: context,
            title: title,
            style: .automatic,
            labels: [:],
            impact: "该字段暂无专用说明；完整技术路径已保留供核对。",
            priority: 900,
            isKnown: false
        )
    }

    private static let exactMetadata: [String: Metadata] = {
        var values: [String: Metadata] = [:]
        func add(
            _ path: String,
            _ section: ConfigChangeSection,
            _ context: String,
            _ title: String,
            style: ValueStyle = .automatic,
            labels: [String: String] = [:],
            impact: String? = nil,
            priority: Int = 100
        ) {
            values[path] = Metadata(
                section: section,
                context: context,
                title: title,
                style: style,
                labels: labels,
                impact: impact,
                priority: priority,
                isKnown: true
            )
        }

        add("/inputBatch/enabled", .messageDelivery, "输入合并 · 总开关", "合并连续输入",
            impact: "应用后收到的新消息生效。关闭后不等待合并。", priority: 6)
        add("/inputBatch/quietWindowMs", .runtime, "输入合并 · 收集窗口", "静默等待",
            style: .milliseconds,
            impact: "每收到一条同范围的新消息都会重新计时；静默达到该时长后才封口提交。", priority: 47)
        add("/inputBatch/hardWindowMs", .runtime, "输入合并 · 收集窗口", "最长收集",
            style: .milliseconds,
            impact: "从第一条消息开始计时。达到上限后直接处理已收到的内容。", priority: 48)
        add("/inputBatch/mediaWaitMs", .runtime, "输入合并 · 附件", "附件处理等待",
            style: .milliseconds,
            impact: "只等待已属于本批的图片或文件完成接收，不会扩大附件或文件系统访问范围。", priority: 49)
        add("/inputBatch/maxItems", .runtime, "输入合并 · 容量", "最大消息数",
            style: .count("条"),
            impact: "达到上限会立即封口；每批按提问人和当前会话隔离。", priority: 50)

        add("/wecom/enabled", .messageDelivery, "企业微信 · 总开关", "机器人消息接入", priority: 5)
        add("/wecom/proactiveSend", .messageDelivery, "企业微信 · 发送授权", "独立消息发送",
            impact: "仅向原私聊发送仍有效的追问、最终回复和文件通知。", priority: 1)
        add("/wecom/inlineMaxBytes", .messageDelivery, "对话与交付 · 回复与长文", "长正文阈值", style: .count("B"),
            impact: "最终消息超过阈值才会另发完整 Markdown 文件。既有结果的交付形式保持不变。", priority: 2)
        add("/wecom/streamMaxLifetimeMs", .messageDelivery, "对话与交付 · 回复与长文", "流式收口时间", style: .milliseconds,
            impact: "仅控制单条回复的持续时间，企微回调提前到期时会更早结束。机器人仍会继续处理。", priority: 3)
        add("/wecom/fileAckTimeoutMs", .messageDelivery, "对话与交付 · 文件发送", "文件回执等待", style: .fileSeconds,
            impact: "只影响每次上传和文件消息的回执等待。企微确认发送后仍需区分客户端收件。", priority: 3)
        add("/wecom/allowGroupChats", .messageDelivery, "企业微信 · 授权范围", "允许群聊", priority: 3)
        add("/wecom/singleInstance", .system, "企业微信 · 运行约束", "单实例运行", priority: 40)
        add("/wecom/credentialsFile", .system, "企业微信 · 凭据", "凭据文件", priority: 80)
        add("/wecom/botIdEnv", .system, "企业微信 · 凭据", "Bot ID 环境变量", priority: 81)
        add("/wecom/botSecretEnv", .system, "企业微信 · 凭据", "Bot Secret 环境变量", priority: 82)
        add("/wecom/trustedAttachmentHostSuffixes", .messageDelivery, "企业微信 · 附件安全", "可信附件域名", priority: 70)

        add("/members/enabled", .runtime, "系统设置 · 企微与服务", "接收私聊消息",
            impact: "企微可见范围内的所有人使用相同权限。关闭后暂停回复所有人的私聊消息。", priority: 1)
        add("/members/sharing/skillRoot", .sharing, "技能", "额外发现目录",
            impact: "仅用于发现技能，目录读取权限由通用能力单独管理。", priority: 5)
        add("/members/sharing/readAttachments", .sharing, "通用能力", "读取本会话附件", priority: 1)
        add("/members/sharing/createFiles", .sharing, "通用能力", "生成并交付文件",
            impact: "停用后，超长正文也不会生成 Markdown 附件。", priority: 2)
        add("/members/sharing/publicSearch", .sharing, "通用能力", "联网搜索",
            impact: "开启后，Codex 可在普通私聊中按需搜索。检索词会发到外部，可能包含内部信息。用 /attachments only 仅处理附件时，不提供搜索或内部查询。", priority: 3)
        add("/members/model", .runtime, "Codex 与模型 · 模型与推理", "私聊模型", priority: 3)
        add("/members/reasoningEffort", .runtime, "Codex 与模型 · 模型与推理", "私聊推理强度", priority: 4)
        add("/members/serviceTier", .runtime, "Codex 与模型 · 模型与推理", "私聊速度档位", style: .serviceTier,
            labels: ["default": "标准", "priority": "快速"], impact: "从新一轮企微对话生效。快速档用量更多。", priority: 5)
        add("/codex/requestTimeoutMs", .runtime, "Codex · 超时", "通信请求超时", style: .milliseconds,
            impact: "用于启动和状态查询等通信。工具调用的等待时间由 Codex 和工具服务管理。", priority: 30)
        add("/codex/turnTimeoutMs", .runtime, "全局执行设置", "单次对话时限", style: .milliseconds,
            impact: "同一次对话中的处理时间累计计算。等待用户补充时暂停计时。", priority: 31)
        add("/codex/environmentPassthrough", .sharing, "Codex · 权限", "环境变量透传", priority: 3)

        add("/limits/maxConcurrentUsers", .runtime, "全局执行设置", "同时处理人数", style: .count("人"),
            impact: "可同时回答多位同事，同一人的问题仍按顺序处理。", priority: 59)
        add("/limits/maxQueuedTasks", .runtime, "全局执行设置", "排队上限", style: .count("个"), priority: 60)
        add("/limits/maxPromptChars", .runtime, "对话限制", "提示文本上限", style: .count("字"), priority: 61)
        add("/limits/maxAttachmentsPerTask", .runtime, "附件限制", "每次对话附件上限", style: .count("个"), priority: 62)
        add("/limits/maxAttachmentBytes", .runtime, "附件限制", "单附件上限", style: .bytes, priority: 63)
        add("/limits/maxTotalAttachmentBytes", .runtime, "附件限制", "附件总量上限", style: .bytes, priority: 64)
        add("/limits/downloadTimeoutMs", .runtime, "附件限制", "下载超时", style: .milliseconds, priority: 65)
        add("/limits/followUpTtlMs", .messageDelivery, "对话与交付 · 输入与等待", "追问有效期", style: .milliseconds,
            impact: "等待用户时释放执行名额。过期后须明确要求继续。", priority: 4)
        add("/limits/extractedTextChars", .runtime, "附件限制", "提取文本上限", style: .count("字"), priority: 67)
        add("/limits/maxImagePixels", .runtime, "附件限制", "图片像素上限", style: .count("像素"), priority: 68)
        add("/limits/maxArchiveExpandedBytes", .runtime, "附件限制", "压缩包展开上限", style: .bytes, priority: 69)
        add("/limits/maxArchiveEntries", .runtime, "附件限制", "压缩包条目上限", style: .count("项"), priority: 70)

        add("/retention/attachmentDays", .maintenance, "会话与存储 · 文件保留时间", "上传附件", style: .count("天"), priority: 10)
        add("/retention/artifactDays", .maintenance, "会话与存储 · 文件保留时间", "生成文件", style: .count("天"), priority: 11)
        add("/retention/redactedLogDays", .maintenance, "数据保留", "脱敏日志", style: .count("天"), priority: 13)
        add("/logging/level", .maintenance, "诊断日志", "日志级别",
            labels: ["fatal": "致命", "error": "错误", "warn": "警告", "info": "信息", "debug": "调试", "trace": "追踪", "silent": "关闭"], priority: 20)
        add("/logging/maxFileMiB", .maintenance, "诊断日志", "单文件上限", style: .count("MiB"), priority: 21)
        add("/logging/maxTotalMiB", .maintenance, "诊断日志", "总量上限", style: .count("MiB"), priority: 22)
        add("/logging/diagnosticBundleDays", .maintenance, "诊断日志", "问题包保留", style: .count("天"), priority: 23)
        add("/logging/wecomCliCapture", .maintenance, "诊断日志", "wecom-cli 采集", priority: 24)

        add("/schemaVersion", .system, "配置文件", "Schema 版本", priority: 90)
        add("/installationId", .system, "配置文件", "安装标识", priority: 91)
        add("/stateDir", .system, "配置文件", "状态目录", priority: 92)
        return values
    }()

    private static func dynamicMetadata(
        _ section: ConfigChangeSection,
        _ context: String,
        _ title: String,
        style: ValueStyle = .automatic,
        labels: [String: String] = [:],
        impact: String? = nil,
        priority: Int,
        isKnown: Bool = true
    ) -> Metadata {
        Metadata(section: section, context: context, title: title, style: style, labels: labels, impact: impact, priority: priority, isKnown: isKnown)
    }

    private static func format(_ value: JSONValue, metadata: Metadata, updating: Bool = false) -> String {
        switch value {
        case .string(let text):
            if case .sharedItem = metadata.style {
                return (updating ? "重新确认" : "已选择") + " · " + text.prefix(12)
            }
            return metadata.labels[text] ?? text
        case .number(let number):
            switch metadata.style {
            case .count(let unit): return "\(numberText(number)) \(unit)"
            case .milliseconds: return durationText(number)
            case .fileSeconds: return "\(numberText(number / 1_000)) 秒"
            case .bytes: return byteText(number)
            case .automatic, .serviceTier, .sharedItem: return numberText(number)
            }
        case .bool(let flag): return flag ? "开启" : "关闭"
        case .null:
            if case .serviceTier = metadata.style { return "跟随 Codex" }
            if case .sharedItem = metadata.style { return updating ? "撤销共享" : "未选择" }
            return "未设置"
        case .array(let items): return "\(items.count) 项"
        case .object(let object): return "\(object.count) 项配置"
        }
    }

    private static func durationText(_ milliseconds: Double) -> String {
        if milliseconds >= 1_000 {
            let seconds = milliseconds / 1_000
            if seconds >= 3_600 {
                let hours = floor(seconds / 3_600)
                let remainingMinutes = floor((seconds - hours * 3_600) / 60)
                let remainingSeconds = seconds - hours * 3_600 - remainingMinutes * 60
                var parts = ["\(numberText(hours)) 小时"]
                if remainingMinutes > 0 { parts.append("\(numberText(remainingMinutes)) 分钟") }
                if remainingSeconds > 0 { parts.append("\(numberText(remainingSeconds)) 秒") }
                return parts.joined(separator: " ")
            }
            if seconds >= 60 {
                let minutes = floor(seconds / 60)
                let remainingSeconds = seconds - minutes * 60
                if remainingSeconds == 0 { return "\(numberText(minutes)) 分钟" }
                return "\(numberText(minutes)) 分 \(numberText(remainingSeconds)) 秒"
            }
            return "\(numberText(seconds)) 秒"
        }
        return "\(numberText(milliseconds)) 毫秒"
    }

    private static func byteText(_ bytes: Double) -> String {
        let magnitude = abs(bytes)
        if magnitude >= 1_048_576 && bytes.truncatingRemainder(dividingBy: 1_048_576) == 0 {
            return "\(numberText(bytes / 1_048_576)) MiB"
        }
        if magnitude >= 1_024 && bytes.truncatingRemainder(dividingBy: 1_024) == 0 {
            return "\(numberText(bytes / 1_024)) KiB"
        }
        return "\(numberText(bytes)) B"
    }

    private static func numberText(_ number: Double) -> String {
        if number.rounded() == number {
            return integerFormatter.string(from: NSNumber(value: Int64(number))) ?? String(Int64(number))
        }
        return decimalFormatter.string(from: NSNumber(value: number)) ?? String(number)
    }

    private static let integerFormatter: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = 0
        return formatter
    }()

    private static let decimalFormatter: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = 2
        return formatter
    }()

    private static func riskOrder(_ risk: String) -> Int {
        switch risk {
        case "high": return 0
        case "medium": return 1
        default: return 2
        }
    }

    private static func pointerComponents(_ path: String) -> [String] {
        path.split(separator: "/", omittingEmptySubsequences: true).map {
            String($0).replacingOccurrences(of: "~1", with: "/").replacingOccurrences(of: "~0", with: "~")
        }
    }

    private static func inferredSection(_ root: String?) -> ConfigChangeSection {
        switch root {
        case "wecom": return .messageDelivery
        case "codex", "limits", "inputBatch": return .runtime
        case "retention", "logging": return .maintenance
        case "schemaVersion", "installationId", "stateDir": return .system
        default: return .other
        }
    }

    private static func rootLabel(_ root: String?) -> String {
        switch root {
        case "inputBatch": return "输入合并"
        case "wecom": return "企业微信"
        case "codex": return "Codex"
        case "limits": return "运行限制"
        case "retention": return "数据保留"
        case "logging": return "诊断日志"
        default: return "其他配置"
        }
    }

    private static func humanizedSegment(_ value: String) -> String {
        let direct: [String: String] = [
            "enabled": "启用状态",
            "mode": "模式",
            "root": "目录",
            "name": "名称",
            "displayName": "显示名称",
            "networkAccess": "网络访问",
            "allowWrite": "写入权限",
        ]
        if let known = direct[value] { return known }
        var result = ""
        for character in value {
            if character.isUppercase, !result.isEmpty { result.append(" ") }
            result.append(character)
        }
        return result.isEmpty ? "配置" : result
    }
}

import SwiftUI

/// Shared by the installer and the control app. Contains no local paths or command output.
struct FileEnvironment: Codable, Sendable, Equatable {
    let available: [String]
    let limited: [String]
    let missing: [String]
    let advice: String

    static let unknown = FileEnvironment(
        available: [], limited: [], missing: [],
        advice: "可继续安装。请稍后在「系统设置 → 上线检查」重新检查文件环境。"
    )

    static func installationReport(_ line: String) -> FileEnvironment? {
        let prefix = "FILE_REPORT "
        guard line.hasPrefix(prefix) else { return nil }
        guard let data = Data(base64Encoded: String(line.dropFirst(prefix.count))),
              let result = try? JSONDecoder().decode(Self.self, from: data), !result.available.isEmpty
        else { return .unknown }
        return result
    }

    var title: String {
        if available.isEmpty { return "文件环境暂未核实" }
        return limited.isEmpty ? "文件组件检查通过" : "基础功能可用，\(limited.count) 项高级功能受限"
    }
}

struct FileEnvironmentView: View {
    let report: FileEnvironment
    var compact = false
    @State private var showDetails = false

    private var details: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !report.available.isEmpty { Text("可用　" + report.available.joined(separator: "、")) }
            if !report.limited.isEmpty { Text("受限　" + report.limited.joined(separator: "、")) }
            if !report.missing.isEmpty { Text("缺少或未通过检查　" + report.missing.joined(separator: "、")) }
            Text(report.advice).foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }

    var body: some View {
        let ready = !report.available.isEmpty && report.limited.isEmpty
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Image(systemName: ready ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(ready ? Color.green : Color.orange).accessibilityHidden(true)
                Text(report.title).font(.headline).fixedSize(horizontal: false, vertical: true)
                if compact {
                    Spacer()
                    Button("文件环境详情") { showDetails = true }
                        .buttonStyle(.link)
                        .popover(isPresented: $showDetails) { details.padding(18).frame(width: 365) }
                }
            }
            if !compact { details }
        }
    }
}

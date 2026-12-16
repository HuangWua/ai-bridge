import SwiftUI
import AppKit

private final class Lifecycle: NSObject, NSApplicationDelegate {
    static var installing = false
    func applicationDidFinishLaunching(_ notification: Notification) { NSApp.activate(ignoringOtherApps: true) }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Self.installing ? .terminateCancel : .terminateNow
    }
}

private func unpackAndRun(_ dir: URL, _ pipe: Pipe, _ progress: @escaping (String) -> Void) {
    let fm = FileManager.default
    defer { try? fm.removeItem(at: dir) }
    guard let resources = Bundle.main.resourceURL else { progress("ERROR_FILES"); return }
    do {
        try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let tar = Process()
        tar.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
        tar.arguments = ["-xzf", resources.appendingPathComponent("Bridge.tar.gz").path, "-C", dir.path]
        tar.standardError = FileHandle.nullDevice
        try tar.run()
        tar.waitUntilExit()
        guard tar.terminationStatus == 0 else { progress("ERROR_FILES"); return }
        let process = Process(), output = Pipe()
        process.executableURL = resources.deletingLastPathComponent().appendingPathComponent("Helpers/node")
        process.currentDirectoryURL = dir
        process.arguments = [dir.appendingPathComponent("install.mjs").path]
        process.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory(), "LANG": "en_US.UTF-8"]
        process.standardInput = pipe
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        var buffer = "", last = ""
        while true {
            let data = output.fileHandleForReading.availableData
            if data.isEmpty { break }
            buffer += String(decoding: data, as: UTF8.self)
            while let end = buffer.firstIndex(of: "\n") {
                last = String(buffer[..<end])
                buffer.removeSubrange(...end)
                if last != "DONE" && !last.hasPrefix("ERROR_") { progress(last) }
            }
        }
        process.waitUntilExit()
        progress(process.terminationStatus == 0 && last == "DONE" ? "DONE" : (last.hasPrefix("ERROR_") ? last : "ERROR_FILES"))
    } catch { progress("ERROR_FILES") }
}

private final class SetupModel: ObservableObject {
    @Published var stage = "WELCOME"
    @Published var bot = ""
    @Published var secret = ""
    private var input: Pipe?
    private(set) var atConnection = false
    private(set) var repairVersion: String?
    private(set) var serviceReady = false
    var canRetry: Bool {
        ["ERROR_FILES", "ERROR_DOWNLOAD", "ERROR_LOGIN", "ERROR_INPUT", "ERROR_ACCESS",
         "ERROR_WRITE", "ERROR_SPACE", "ERROR_SERVICE", "ERROR_CONTROL"].contains(stage)
    }
    var busy: Bool { ["UNPACK","CLI","CHECK","SERVICE","CONTROL"].contains(stage) }
    var error: Bool { stage.hasPrefix("ERROR_") }
    let messages = [
        "UNPACK": "正在解包服务和控制台…",
        "CLI": "正在下载并验证 Codex CLI，请保持网络连接。首次准备可能需要几分钟。",
        "CHECK": "正在检查运行环境并配置控制台…",
        "SERVICE": "正在启动后台服务并连接企业微信…",
        "CONTROL": "正在安装控制台…",
        "ERROR_EXISTING": "找到了原来的控制台，已保留现有安装。可以在访达中查看它的位置。升级请按维护手册操作。",
        "ERROR_ACCOUNT": "请使用自己的 Mac 账号打开安装包，无需管理员权限。",
        "ERROR_APP_CONFLICT": "应用程序目录中存在同名项目或无法识别的控制台。已保留原文件，请先核对。",
        "ERROR_RUNNING": "发现服务运行记录，缺少可核对的完整安装资料。请保留状态目录和锁文件，按维护手册检查。",
        "ERROR_SERVICE_EXISTS": "发现后台服务或登录启动项。请按维护手册核对服务是否就绪，保留已有数据。",
        "ERROR_DATABASE": "发现会话数据库。为保护历史记录，未继续安装。请按维护手册核对原服务。",
        "ERROR_STATE": "无法确认状态目录属于本次首次安装。请保留目录，按维护手册核对安装记录和权限。",
        "ERROR_CHANGED": "首次安装标记或配置已变化。请退出其他安装窗口，核对原配置后再继续。未覆盖已有设置。",
        "ERROR_CREDENTIAL_FILE": "凭据文件已变化或权限不符合要求，未覆盖。请退出其他安装窗口，核对文件权限。",
        "ERROR_MISMATCH": "现有服务、配置或版本与安装记录不匹配，无法安全补装控制台。已保留原文件，请核对部署记录。",
        "ERROR_RECOVERY": "上次服务安装尚未确认或另一操作正在进行。已保留原文件，请按维护手册检查服务和部署记录。",
        "ERROR_ACCESS": "无法访问本机安装目录。请确认当前 Mac 用户有权访问自己的应用和状态目录，然后重试。",
        "ERROR_WRITE": "无法保存机器人凭据。请检查当前用户对状态目录的写入权限和磁盘空间，再点重试。",
        "ERROR_SPACE": "磁盘可用空间不足或已达到容量限制。请留出至少 3 GB 空间再重试。",
        "ERROR_FILES": "无法准备本地文件。请检查磁盘空间和当前用户的应用目录权限，或重新下载完整安装包。",
        "ERROR_DOWNLOAD": "未能下载或验证 Codex CLI。请检查 GitHub 连接及可用空间，然后重试。",
        "ERROR_LOGIN": "未能确认 Codex 登录。请用当前 Mac 用户登录 Codex，确认可以对话后重试。",
        "ERROR_INPUT": "请检查机器人凭据，重新输入完整的 Bot ID 和 Bot Secret。",
        "ERROR_SERVICE": "服务启动或连接未通过检查。请检查网络、机器人凭据及是否被其他设备占用。如已写入服务，请先查阅恢复步骤。",
        "ERROR_CONTROL": "服务已安装，控制台尚未确认。请核对应用程序目录权限并重试，安装器会先检查能否单独补装控制台。"
    ]
    func prepare() {
        guard !busy else { return }
        atConnection = false
        repairVersion = nil
        serviceReady = false
        stage = "UNPACK"
        let pipe = Pipe()
        input = pipe
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ai-bridge-" + UUID().uuidString)
        DispatchQueue.global(qos: .userInitiated).async {
            unpackAndRun(dir, pipe) { phase in
                DispatchQueue.main.async {
                    let fields = phase.split(separator: " ")
                    if fields.count == 3, fields.first == "REPAIR" {
                        self.repairVersion = String(fields[1])
                        self.serviceReady = fields[2] == "READY"
                        self.stage = "REPAIR"
                    } else {
                        if phase == "READY" { self.atConnection = true }
                        self.stage = phase
                    }
                    if self.error || phase == "DONE" {
                        Lifecycle.installing = false
                        self.input = nil
                    }
                }
            }
        }
    }
    func submit() {
        guard let writer = input?.fileHandleForWriting else { return }
        let payload: [String: String]
        if stage == "REPAIR", let version = repairVersion {
            payload = ["action": "repair", "version": version]
            stage = "CONTROL"
        } else if stage == "READY" {
            payload = ["botId": bot, "botSecret": secret]
            stage = "SERVICE"
        } else { return }
        Lifecycle.installing = true
        defer { bot = ""; secret = ""; try? writer.close() }
        do {
            try writer.write(contentsOf: JSONEncoder().encode(payload))
        } catch { Lifecycle.installing = false; stage = repairVersion == nil ? "ERROR_INPUT" : "ERROR_RECOVERY" }
    }
}

private struct ControllerLocation: View {
    let canOpen: Bool
    private var application: URL {
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
        let app = folder.appendingPathComponent("AI Bridge.app")
        if !canOpen && !FileManager.default.fileExists(atPath: app.path) {
            return folder.appendingPathComponent("企微 Codex Bridge 控制台.app")
        }
        return app
    }
    var body: some View {
        Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([application]) }
        if canOpen {
            Button("打开 AI Bridge") {
                let app = application
                if NSWorkspace.shared.open(app) { NSApp.terminate(nil) }
                else { NSWorkspace.shared.activateFileViewerSelecting([app]) }
            }.keyboardShortcut(.defaultAction)
        }
    }
}

private struct Installer: View {
    @StateObject private var model = SetupModel()
    private let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    private var current: Int {
        if model.stage == "DONE" { return 2 }
        return model.atConnection || model.repairVersion != nil ? 1 : 0
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 12) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 64, height: 64).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("AI Bridge").font(.largeTitle.bold())
                    Text("企业微信私聊助手   ·   \(version)   ·   Apple 芯片").foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 12) {
                ForEach(0..<3) { index in
                    VStack(alignment: .leading,spacing: 8) {
                        Capsule().fill(index <= current ? Color.accentColor : Color.secondary.opacity(0.2)).frame(height: 4)
                        Text(["1   准备环境", model.repairVersion == nil ? "2   连接企微" : "2   补装控制台", "3   完成"][index]).font(.headline)
                    }
                }
            }
            if model.busy {
                ProgressView().progressViewStyle(.linear)
                Text(model.messages[model.stage] ?? "").fixedSize(horizontal: false, vertical: true)
                if Lifecycle.installing { Text("安装期间请勿关闭窗口或推出磁盘映像。").foregroundStyle(.secondary) }
            } else if model.error {
                Label("安装未完成", systemImage: "exclamationmark.triangle").font(.title2.bold())
                Text(model.messages[model.stage] ?? "请核对安装状态后重试。").fixedSize(horizontal: false, vertical: true)
                HStack {
                    Text("错误码  \(model.stage.dropFirst(6))").font(.callout.monospaced()).textSelection(.enabled)
                    Spacer()
                    Link("查看维护手册", destination: URL(string:"https://github.com/HuangWua/ai-bridge/blob/main/docs/operations.md#first-install")!)
                }
            } else if model.stage == "REPAIR", let installed = model.repairVersion {
                Label("已安装服务，缺少控制台", systemImage: "macwindow")
                    .font(.title2.bold())
                Text("AI Bridge \(installed) · \(model.serviceReady ? "服务已就绪" : "服务状态待核对")")
                Text("只补装与服务匹配的 \(installed) 控制台。无需重新输入凭据，不重启服务，保留原配置和会话。")
                    .fixedSize(horizontal: false, vertical: true)
                Text("~/Applications/AI Bridge.app").font(.callout.monospaced()).textSelection(.enabled)
            } else if model.stage == "READY" {
                Text("输入企微智能机器人的长连接凭据").font(.title3.bold())
                VStack(spacing: 12) {
                    SecureField("Bot ID", text: $model.bot)
                    SecureField("Bot Secret", text: $model.secret)
                }.textFieldStyle(.roundedBorder).controlSize(.large)
                Text("凭据保存在当前用户的私有目录。安装后服务会连接企微，默认不接收私聊。").foregroundStyle(.secondary)
            } else if model.stage == "DONE" {
                Label("已安装到你的应用程序目录",systemImage:"checkmark.circle.fill").foregroundStyle(.green).font(.title2.bold())
                Text("~/Applications/AI Bridge.app").font(.callout.monospaced()).textSelection(.enabled)
                if let installed = model.repairVersion {
                    Text("已补装 AI Bridge \(installed) 控制台。请打开「运行概览」核对服务和企微连接状态。")
                } else {
                    Text("在「系统设置 → 企微与服务」开启「接收私聊消息」，再到「变更与回滚」生成清单并确认应用。")
                }
                Text("现在可以推出安装磁盘。").foregroundStyle(.secondary)
            } else {
                Text("首次安装或补装控制台").font(.title2.bold())
                Text("如果上次安装后找不到 App，点击「开始准备」检查现有服务。确认匹配后可单独补装控制台。")
                Text("首次安装请登录 Codex，准备支持长连接的企微机器人并预留 3 GB 空间。同一机器人请勿连接多台设备。").foregroundStyle(.secondary)
                Text("已有服务会保留，安装器不会替你升级。").font(.callout.bold())
            }
            Spacer(minLength: 0)
            Divider()
            HStack {
                Text("无需管理员权限").foregroundStyle(.secondary)
                Spacer()
                if model.stage == "DONE" {
                    ControllerLocation(canOpen: true)
                } else {
                    Button("退出") { NSApp.terminate(nil) }.disabled(Lifecycle.installing && model.busy)
                    if model.stage == "REPAIR" {
                        Button("仅补装控制台") { model.submit() }.keyboardShortcut(.defaultAction)
                    } else if model.stage == "ERROR_EXISTING" {
                        ControllerLocation(canOpen: false)
                    } else if model.stage == "READY" {
                        Button("安装并连接") { model.submit() }
                            .disabled(model.bot.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || model.secret.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                            .keyboardShortcut(.defaultAction)
                    } else if model.stage == "WELCOME" || model.canRetry {
                        Button(model.error ? "重试" : "开始准备") { model.prepare() }.keyboardShortcut(.defaultAction)
                    }
                }
            }.controlSize(.large)
        }
        .padding(30).frame(width: 550).frame(minHeight: 450).lineSpacing(4)
        .interactiveDismissDisabled(model.busy && Lifecycle.installing)
    }
}

@main
struct SetupApplication: App {
    @NSApplicationDelegateAdaptor(Lifecycle.self) private var lifecycle
    var body: some Scene {
        Window("安装 AI Bridge",id:"setup") { Installer() }.windowResizability(.contentSize)
    }
}

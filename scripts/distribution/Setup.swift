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
    var canRetry: Bool {
        ["ERROR_FILES", "ERROR_DOWNLOAD", "ERROR_LOGIN", "ERROR_INPUT", "ERROR_ACCESS",
         "ERROR_WRITE", "ERROR_SPACE", "ERROR_SERVICE"].contains(stage)
    }
    var busy: Bool { ["UNPACK","CLI","CHECK","SERVICE","CONTROL"].contains(stage) }
    var error: Bool { stage.hasPrefix("ERROR_") }
    let messages = [
        "UNPACK": "正在解包服务和控制台…",
        "CLI": "正在下载并验证 Codex CLI，请保持网络连接。首次准备可能需要几分钟。",
        "CHECK": "正在检查运行环境并配置控制台…",
        "SERVICE": "正在启动后台服务并连接企业微信…",
        "CONTROL": "正在安装控制台…",
        "ERROR_EXISTING": "当前用户已安装 AI Bridge。请打开原控制台查看状态，升级时按维护手册操作。",
        "ERROR_ACCOUNT": "请使用自己的 Mac 账号打开安装包，无需管理员权限。",
        "ERROR_APP_CONFLICT": "应用程序目录中存在同名项目或无法识别的控制台。已保留原文件，请先核对。",
        "ERROR_RUNNING": "检测到服务运行记录。请先查看原控制台的服务状态，不要删除锁文件或重复安装。",
        "ERROR_SERVICE_EXISTS": "发现后台服务或登录启动项。请按维护手册核对服务是否就绪，保留已有数据。",
        "ERROR_DATABASE": "发现会话数据库。为保护历史记录，未继续安装。请按维护手册核对原服务。",
        "ERROR_STATE": "无法确认状态目录属于本次首次安装。请保留目录，按维护手册核对安装记录和权限。",
        "ERROR_CHANGED": "首次安装标记或配置已变化。请退出其他安装窗口，核对原配置后再继续。未覆盖已有设置。",
        "ERROR_CREDENTIAL_FILE": "凭据文件已变化或权限不符合要求，未覆盖。请退出其他安装窗口，核对文件权限。",
        "ERROR_RECOVERY": "另一个管理操作正在进行，或上次服务安装尚未完成。请先核对部署记录，保留原文件。",
        "ERROR_ACCESS": "无法访问本机安装目录。请确认当前 Mac 用户有权访问自己的应用和状态目录，然后重试。",
        "ERROR_WRITE": "无法保存机器人凭据。请检查当前用户对状态目录的写入权限和磁盘空间，再点重试。",
        "ERROR_SPACE": "磁盘可用空间不足或已达到容量限制。请留出至少 3 GB 空间再重试。",
        "ERROR_FILES": "无法准备本地文件。请检查磁盘空间和当前用户的应用目录权限，或重新下载完整安装包。",
        "ERROR_DOWNLOAD": "未能下载或验证 Codex CLI。请检查 GitHub 连接及可用空间，然后重试。",
        "ERROR_LOGIN": "未能确认 Codex 登录。请用当前 Mac 用户登录 Codex，确认可以对话后重试。",
        "ERROR_INPUT": "请检查机器人凭据，重新输入完整的 Bot ID 和 Bot Secret。",
        "ERROR_SERVICE": "服务启动或连接未通过检查。请检查网络、机器人凭据及是否被其他设备占用。如已写入服务，请先查阅恢复步骤。",
        "ERROR_CONTROL": "服务已安装，控制台尚未确认。请按维护手册恢复控制台，不要重复启动服务。"
    ]
    func prepare() {
        guard !busy else { return }
        atConnection = false
        stage = "UNPACK"
        let pipe = Pipe()
        input = pipe
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ai-bridge-" + UUID().uuidString)
        DispatchQueue.global(qos: .userInitiated).async {
            unpackAndRun(dir, pipe) { phase in
                DispatchQueue.main.async {
                    if phase == "READY" { self.atConnection = true }
                    self.stage = phase
                    if self.error || phase == "DONE" {
                        Lifecycle.installing = false
                        self.input = nil
                    }
                }
            }
        }
    }
    func submit() {
        guard stage == "READY", let writer = input?.fileHandleForWriting else { return }
        Lifecycle.installing = true
        stage = "SERVICE"
        defer { bot = ""; secret = ""; try? writer.close() }
        do {
            try writer.write(contentsOf: JSONEncoder().encode(["botId":bot,"botSecret":secret]))
        } catch { Lifecycle.installing = false; stage = "ERROR_INPUT" }
    }
}

private struct Installer: View {
    @StateObject private var model = SetupModel()
    private let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    private var current: Int {
        if model.stage == "DONE" { return 2 }
        return model.atConnection ? 1 : 0
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 12) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 64, height: 64)
                VStack(alignment: .leading, spacing: 4) {
                    Text("AI Bridge").font(.largeTitle.bold())
                    Text("企业微信私聊助手   ·   \(version)   ·   Apple 芯片").foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 12) {
                ForEach(0..<3) { index in
                    VStack(alignment: .leading,spacing: 8) {
                        Capsule().fill(index <= current ? Color.accentColor : Color.secondary.opacity(0.2)).frame(height: 4)
                        Text(["1   准备环境","2   连接企微","3   完成"][index]).font(.headline)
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
            } else if model.stage == "READY" {
                Text("输入企微智能机器人的长连接凭据").font(.title3.bold())
                VStack(spacing: 12) {
                    SecureField("Bot ID", text: $model.bot)
                    SecureField("Bot Secret", text: $model.secret)
                }.textFieldStyle(.roundedBorder).controlSize(.large)
                Text("凭据保存在当前用户的私有目录。安装后服务会连接企微，默认不接收私聊。").foregroundStyle(.secondary)
            } else if model.stage == "DONE" {
                Label("已安装到你的应用程序目录",systemImage:"checkmark.circle.fill").foregroundStyle(.green).font(.title2.bold())
                Text("打开控制台，在「系统设置 → 企微与服务」开启「接收私聊消息」，再到「变更与回滚」生成清单并确认应用。")
                Text("现在可以推出安装磁盘。").foregroundStyle(.secondary)
            } else {
                Text("为当前 Mac 用户安装").font(.title2.bold())
                Text("请先登录 Codex，并准备一个支持长连接的企微智能机器人。请勿让多台设备连接同一个机器人。")
                Text("将下载官方 Codex CLI，安装后台服务、登录启动项和控制台。请预留至少 3 GB 空间。").foregroundStyle(.secondary)
                Text("仅用于首次安装。已有安装会保留。").font(.callout.bold())
            }
            Spacer(minLength: 0)
            Divider()
            HStack {
                Text("无需管理员权限").foregroundStyle(.secondary)
                Spacer()
                if model.stage == "DONE" {
                    Button("打开 AI Bridge") {
                        let app = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/AI Bridge.app")
                        if NSWorkspace.shared.open(app) { NSApp.terminate(nil) }
                    }.keyboardShortcut(.defaultAction)
                } else {
                    Button("退出") { NSApp.terminate(nil) }.disabled(Lifecycle.installing && model.busy)
                    if model.stage == "READY" {
                        Button("安装并连接") { model.submit() }
                            .disabled(model.bot.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || model.secret.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                            .keyboardShortcut(.defaultAction)
                    } else if model.stage == "WELCOME" || model.canRetry {
                        Button(model.error ? "重试" : "开始准备") { model.prepare() }.keyboardShortcut(.defaultAction)
                    }
                }
            }.controlSize(.large)
        }
        .padding(30).frame(width: 550,height: 450).lineSpacing(4)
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

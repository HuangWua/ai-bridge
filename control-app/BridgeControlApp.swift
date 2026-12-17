import SwiftUI

@main
struct BridgeControlApp: App {
    var body: some Scene {
        WindowGroup("AI Bridge") {
            #if BRIDGE_PREVIEW
            DemoConsole()
            #else
            ConsoleRootView(store: BridgeStore())
            #endif
        }
        .defaultSize(width: 1180, height: 780)
        .windowResizability(.contentMinSize)
    }
}

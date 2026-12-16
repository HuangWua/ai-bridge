import SwiftUI

@main
struct BridgeControlApp: App {
    var body: some Scene {
        WindowGroup("AI Bridge") {
            #if BRIDGE_PREVIEW
            DemoConsole().preferredColorScheme(.light)
            #else
            ConsoleRootView(store: BridgeStore()).preferredColorScheme(.light)
            #endif
        }
        .defaultSize(width: 1180, height: 780)
        .windowResizability(.contentMinSize)
    }
}

import AppKit
import BurnBarCore

@main
@MainActor
final class BurnBarApp: NSObject, NSApplicationDelegate {
    private let settings = SettingsStore()
    // Created first and independently of any window: nothing about the UI may
    // stop the app from staying current.
    private let updates = UpdateController()
    private lazy var model = AppModel(settings: settings)
    private lazy var settingsWindow = SettingsWindow(model: model, updates: updates)
    private lazy var statusItem = StatusItemController(
        model: model, updates: updates, openSettings: { [weak self] in self?.settingsWindow.show() }
    )

    static func main() {
        let app = NSApplication.shared
        let delegate = BurnBarApp()
        app.delegate = delegate
        app.mainMenu = editMenu()
        app.run()
        _ = delegate
    }

    /// Menu bar apps show no menu, but ⌘C, ⌘W and ⌘Q are looked up in one.
    private static func editMenu() -> NSMenu {
        let menu = NSMenu()
        let item = menu.addItem(withTitle: "", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        submenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        submenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        submenu.addItem(withTitle: "Quit whoburnedmore", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = submenu
        return menu
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Writing a command to a sidecar that just exited must fail the write,
        // not kill the app with SIGPIPE.
        signal(SIGPIPE, SIG_IGN)
        _ = statusItem
        model.start()
        if !settings.setupDone {
            settingsWindow.show()
            settings.setupDone = true
        }
        // Used by scripts/check-launch.sh and for screenshots.
        switch ProcessInfo.processInfo.environment["BURNBAR_OPEN"] {
        case "dashboard": DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.statusItem.open() }
        case "settings": settingsWindow.show()
        default: break
        }
    }

    /// Opening the app again (Finder, Spotlight) shows the dashboard. It is also
    /// the way in when a crowded menu bar hides the icon.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        statusItem.open()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) { model.stop() }
}

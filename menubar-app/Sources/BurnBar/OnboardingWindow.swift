import AppKit
import BurnBarCore
import SwiftUI

/// First-run welcome: local tracking starts immediately, while every capability
/// that asks macOS for access remains an explicit user choice.
@MainActor
enum OnboardingWindow {
    private static var window: NSWindow?
    private static var closeMonitor: OnboardingCloseMonitor?

    static func releaseWindow() {
        window = nil
    }

    static func showIfNeeded(model: AppModel, settings: SettingsStore) {
        guard !settings.onboardingDone, window == nil else { return }
        let hosting = NSHostingController(
            rootView: ScrollView { OnboardingView().environmentObject(model).environmentObject(settings) }
        )
        hosting.sizingOptions = []  // see DebugWindow: sizing negotiation loops
        let w = NSWindow(contentViewController: hosting)
        w.title = "Welcome to whoburnedmore"
        w.setContentSize(NSSize(width: 520, height: min(630, (NSScreen.main?.visibleFrame.height ?? 700) - 48)))
        w.styleMask = [.titled, .closable]
        w.isReleasedWhenClosed = false
        let monitor = OnboardingCloseMonitor(settings: settings)
        w.delegate = monitor
        closeMonitor = monitor
        w.level = .floating
        w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        window = w
        WindowShot.arm { OnboardingView().environmentObject(model).environmentObject(settings).frame(width: 520).environment(\.colorScheme, .dark).background(Color(red: 0.11, green: 0.11, blue: 0.125)) }
    }

    static func close() {
        window?.close()
        window = nil
    }
}

struct OnboardingView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore
    @State private var launchAtLogin = LaunchAtLogin.isEnabled

    /// Cheap synchronous detection — good enough for the welcome chips; the
    /// live snapshot refines it seconds later.
    static func detectTools() -> [(name: String, found: Bool)] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let fm = FileManager.default
        func has(_ path: String) -> Bool { fm.fileExists(atPath: home.appendingPathComponent(path).path) }
        return [
            ("Claude Code", has(".claude") || has(".config/claude")),
            ("Codex", has(".codex")),
            ("Cursor", has("Library/Application Support/Cursor")),
            ("Cline/Roo", has("Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev")
                || has("Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline")),
            ("Continue", has(".continue")),
        ]
    }

    private let tools = Self.detectTools()

    var body: some View {
        let signedInHandle = WbmClient.configuredHandle()
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                BurnFlame(size: 20)
                Text("Your usage in the menu bar").font(.title2.weight(.bold))
            }
            Text("Click the flame in the menu bar to see tokens, estimated cost and limits. Local tracking starts automatically.")
                .foregroundStyle(.secondary)

            Text(tools.contains(where: { $0.found }) ? "Detected on this Mac" : "No tool folders found yet. Open a coding tool to get started.")
                .font(.headline)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), alignment: .leading)], alignment: .leading, spacing: 8) {
                ForEach(tools, id: \.name) { tool in
                    HStack(spacing: 4) {
                        Image(systemName: tool.found ? "checkmark.circle.fill" : "circle.dashed")
                            .foregroundStyle(tool.found ? .green : .secondary)
                        Text(tool.name).font(.callout)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(.quaternary.opacity(0.5), in: Capsule())
                    .opacity(tool.found ? 1 : 0.5)
                }
            }

            Divider()

            Text("Optional settings").font(.headline)
            VStack(alignment: .leading, spacing: 10) {
                Toggle("Launch at login", isOn: $launchAtLogin)
                    .onChange(of: launchAtLogin) { _, on in
                        LaunchAtLogin.set(on)
                        launchAtLogin = LaunchAtLogin.isEnabled
                    }
                Text("Start tracking automatically when you sign in to this Mac.")
                    .font(.caption).foregroundStyle(.secondary)

                HStack {
                    Button(settings.notificationsEnabled ? "Notifications enabled ✓" : "Enable notifications") {
                        model.setNotificationsEnabled(true)
                    }
                    .disabled(settings.notificationsEnabled)
                    Text("Limit, reset, and daily-rank alerts")
                        .font(.caption).foregroundStyle(.secondary)
                }

                NotificationAccessHint()
                HStack {
                    Button(settings.claudeLimitsEnabled ? "Claude limits enabled ✓" : "Enable Claude limits") {
                        Task { await model.setClaudeLimitsEnabled(true) }
                    }
                    .buttonStyle(.borderedProminent).tint(.orange)
                    .disabled(settings.claudeLimitsEnabled)
                    Text("Use Claude Code’s Keychain sign-in")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Text("Codex limits are read locally from Codex session files and need no additional permission.")
                    .font(.caption).foregroundStyle(.secondary)

                Toggle("Keep my leaderboard total in sync", isOn: Binding(
                    get: { settings.syncEnabled },
                    set: { model.setLeaderboardSyncEnabled($0) }
                ))
                Text("Shares usage totals when signed in. Prompts and code stay on your Mac.")
                    .font(.caption).foregroundStyle(.secondary)
            }

            Divider()

            Label {
                Text("Daily leaderboard").font(.headline)
            } icon: { Image(systemName: "trophy.fill").foregroundStyle(.orange) }
            Text("Compare usage with other developers or keep tracking locally.")
                .font(.callout).foregroundStyle(.secondary)
            HStack {
                Button("See the leaderboard ↗") {
                    if let url = URL(string: "https://whoburnedmore.com") { NSWorkspace.shared.open(url) }
                }
                if let signedInHandle {
                    Text("Signed in as @\(signedInHandle).")
                        .font(.callout)
                } else if WbmClient.hasCliToken() {
                    Text("Signed in.")
                        .font(.callout)
                } else {
                    Button("Connect account") {
                        settings.onboardingDone = true
                        OnboardingWindow.close()
                        SettingsWindow.show(model: model, settings: settings, pane: .account)
                    }
                }
                Spacer()
                Button("Done") {
                    settings.onboardingDone = true
                    OnboardingWindow.close()
                }
                .buttonStyle(.borderedProminent).tint(.orange)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 520)
    }
}

/// The window close button has to finish onboarding too, not only Done / Connect.
@MainActor
private final class OnboardingCloseMonitor: NSObject, NSWindowDelegate {
    private let settings: SettingsStore

    init(settings: SettingsStore) {
        self.settings = settings
    }

    func windowWillClose(_ notification: Notification) {
        settings.onboardingDone = true
        OnboardingWindow.releaseWindow()
    }
}

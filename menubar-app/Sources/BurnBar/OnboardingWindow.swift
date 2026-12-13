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
        if !settings.onboardingDone { show(model: model, settings: settings) }
    }

    static func show(model: AppModel, settings: SettingsStore) {
        if let path = ProcessInfo.processInfo.environment["BURNBAR_SHOT_PATH"], !path.isEmpty {
            WindowShot.arm {
                OnboardingView(renderStatic: true)
                    .environmentObject(model).environmentObject(settings)
                    .environment(\.colorScheme, .dark)
                    .background(Color(red: 0.11, green: 0.11, blue: 0.125))
            }
            return
        }
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let hosting = NSHostingController(
            rootView: OnboardingView().environmentObject(model).environmentObject(settings)
        )
        hosting.sizingOptions = []  // see DebugWindow: sizing negotiation loops
        let w = NSWindow(contentViewController: hosting)
        w.title = settings.onboardingDone ? "whoburnedmore setup" : "Welcome to whoburnedmore"
        w.setContentSize(NSSize(width: 520, height: min(settings.onboardingDone ? 530 : 564, (NSScreen.main?.visibleFrame.height ?? 700) - 48)))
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
    }

    static func close() {
        window?.close()
        window = nil
    }
}

struct OnboardingView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore
    var renderStatic = false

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
        VStack(spacing: 0) {
            if renderStatic {
                content
            } else {
                ScrollView { content }
            }
            Divider()
            HStack {
                Text("Change these anytime in Settings → General.")
                    .font(.callout).foregroundStyle(.secondary)
                Spacer()
                Button { OnboardingWindow.close() } label: {
                    Text("Done").fontWeight(.semibold).foregroundStyle(.black)
                        .padding(.horizontal, 22).padding(.vertical, 7)
                        .background(.orange, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain).keyboardShortcut(.defaultAction)
            }
            .padding(.horizontal, 24).padding(.vertical, 14)
        }
        .frame(width: 520)
    }

    private var content: some View {
        let signedInHandle = WbmClient.configuredHandle()
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                BurnFlame(size: 22)
                Text(settings.onboardingDone ? "Review your setup" : "Your usage in the menu bar")
                    .font(.title2.weight(.bold))
            }
            Text("Click the flame to see tokens, estimated cost and limits. Local tracking starts automatically.")
                .foregroundStyle(.secondary)
            if !settings.onboardingDone {
                detectedTools
            }
            StartupOptions()
                .padding(14)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 12))
            Text("Optional features").font(.headline).padding(.top, 2)
            option("Enable notifications", detail: "Get alerts for limits, resets and rank changes.", isOn: Binding(
                get: { settings.notificationsEnabled },
                set: { model.setNotificationsEnabled($0) }
            ))
            NotificationAccessHint()
            option("Enable Claude limits", detail: "Use Claude Code’s Keychain sign-in. Codex limits are read locally.", isOn: Binding(
                get: { settings.claudeLimitsEnabled },
                set: { enabled in Task { await model.setClaudeLimitsEnabled(enabled) } }
            ))
            option("Sync my leaderboard total", detail: "When signed in, share usage totals. Prompts and code stay on your Mac.", isOn: Binding(
                get: { settings.syncEnabled },
                set: { model.setLeaderboardSyncEnabled($0) }
            ))
            HStack {
                if let signedInHandle {
                    Text("Signed in as @\(signedInHandle)").lineLimit(1).truncationMode(.middle)
                } else if WbmClient.hasCliToken() {
                    Text("Signed in")
                } else {
                    Button("Connect account") {
                        OnboardingWindow.close()
                        SettingsWindow.show(model: model, settings: settings, pane: .account)
                    }
                }
                Spacer()
                Button("See the leaderboard ↗") {
                    if let url = URL(string: "https://whoburnedmore.com") { NSWorkspace.shared.open(url) }
                }
            }
            .font(.callout).buttonStyle(.plain).foregroundStyle(.orange).padding(.leading, 22)
        }
        .padding(.horizontal, 24).padding(.vertical, 18)
        .frame(width: 520)
    }

    private func option(_ title: String, detail: String, isOn: Binding<Bool>) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).fontWeight(.medium)
                Text(detail).foregroundStyle(.secondary).font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }.toggleStyle(CheckToggleStyle())
    }

    private var detectedTools: some View {
        let detected = tools.filter(\.found)
        return HStack(spacing: 6) {
            if detected.isEmpty {
                Text("Open a coding tool to start recording usage.").foregroundStyle(.secondary)
            } else {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text("Detected").foregroundStyle(.secondary)
                Text(detected.map(\.name).joined(separator: " · ")).fontWeight(.medium)
            }
        }.font(.callout)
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
        settings.startupSetupReviewed = true
        settings.onboardingDone = true
        OnboardingWindow.releaseWindow()
    }
}

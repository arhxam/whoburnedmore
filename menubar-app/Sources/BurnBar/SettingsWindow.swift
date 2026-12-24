import AppKit
import BurnBarCore
import ServiceManagement
import SwiftUI

@MainActor
final class SettingsWindow {
    private let model: AppModel
    private let updates: UpdateController
    private var window: NSWindow?

    init(model: AppModel, updates: UpdateController) {
        self.model = model
        self.updates = updates
    }

    func show() {
        if window == nil {
            let hosting = NSHostingController(rootView: SettingsView(
                model: model, settings: model.settings, updates: updates, welcome: !model.settings.setupDone
            ))
            hosting.sizingOptions = .preferredContentSize
            let new = NSWindow(contentViewController: hosting)
            new.title = "whoburnedmore"
            new.styleMask = [.titled, .closable]
            new.isReleasedWhenClosed = false
            new.center()
            window = new
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }
}

/// Every setting, on one page. It opens once by itself after installing.
struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var settings: SettingsStore
    @ObservedObject var updates: UpdateController
    let welcome: Bool

    @ObservedObject private var login = LoginItem.shared
    @StateObject private var signIn = DeviceFlow()

    var body: some View {
        Form {
            if welcome {
                Text("whoburnedmore is now in your menu bar, counting the tokens your coding tools use on this Mac. Everything below is optional.")
            }
            Section {
                Picker("Show in the menu bar", selection: $settings.menuBarValue) {
                    ForEach(MenuBarValue.allCases, id: \.self) { Text($0.label) }
                }
                Toggle("Open at login", isOn: Binding(
                    get: { login.status == .enabled || login.status == .requiresApproval },
                    set: { login.setEnabled($0) }
                ))
                if login.status == .requiresApproval || login.failure != nil {
                    LabeledContent(login.failure ?? "macOS needs your approval") {
                        Button("Open Login Items…") { SMAppService.openSystemSettingsLoginItems() }
                    }
                    .foregroundStyle(.orange)
                }
            }
            Section { leaderboard } header: { Text("Leaderboard") } footer: {
                footnote("Shares token totals per day, tool and model. Never prompts, code or file names.")
            }
            Section {
                Toggle("Show Claude limits", isOn: Binding(
                    get: { settings.claudeLimitsEnabled }, set: { model.setClaudeLimitsEnabled($0) }
                ))
                Toggle("Notify me at 80%, at 95% and after a reset", isOn: Binding(
                    get: { settings.notificationsEnabled }, set: { model.setNotificationsEnabled($0) }
                ))
                if model.notificationsDenied {
                    LabeledContent("Notifications are off for this app in macOS") {
                        Button("Open Notifications…") {
                            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!)
                        }
                    }
                    .foregroundStyle(.orange)
                }
            } header: { Text("Limits") } footer: {
                footnote("Claude limits use Claude Code’s sign-in from your Keychain, and macOS may ask you to allow it. Codex and Cursor limits show up by themselves.")
            }
            Section("Updates") {
                Toggle("Install updates automatically", isOn: Binding(
                    get: { updates.installsAutomatically }, set: { updates.setInstallsAutomatically($0) }
                ))
                LabeledContent("Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")") {
                    Button("Check for updates") { updates.check() }.disabled(!updates.canCheck)
                }
            }
        }
        .formStyle(.grouped)
        .scrollDisabled(true)
        .frame(width: 460)
        .fixedSize()
        .onAppear { login.refresh() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in login.refresh() }
        .onChange(of: signIn.state) { _, state in
            if case .connected = state {
                model.setSyncEnabled(true)
                signIn.cancel()
            }
        }
    }

    @ViewBuilder private var leaderboard: some View {
        if let handle = model.account.handle {
            Toggle("Share my usage as @\(handle)", isOn: Binding(
                get: { settings.syncEnabled }, set: { model.setSyncEnabled($0) }
            ))
            LabeledContent(syncStatus) {
                Button("Sync now") { Task { await model.syncNow() } }.disabled(model.syncing || !settings.syncEnabled)
                Button("Open my profile") { WbmClient.profileURL(handle).map { _ = NSWorkspace.shared.open($0) } }
            }
        } else {
            switch signIn.state {
            case .idle, .connected:
                LabeledContent(model.signInExpired ? "Your sign-in expired" : "See how your usage ranks") {
                    Button(model.signInExpired ? "Sign in again" : "Join the leaderboard") { signIn.start() }
                }
            case .starting:
                LabeledContent("Opening your browser…") { Button("Cancel") { signIn.cancel() } }
            case .waiting(let code):
                LabeledContent {
                    Button("Cancel") { signIn.cancel() }
                } label: {
                    Text("Approve code \(Text(code).bold().monospaced()) in your browser")
                }
            case .failed(let reason):
                LabeledContent(reason) { Button("Try again") { signIn.start() } }.foregroundStyle(.orange)
            }
        }
    }

    private var syncStatus: String {
        if !settings.syncEnabled { return "Sharing is off" }
        if model.syncing { return "Syncing…" }
        if let problem = model.syncProblem { return problem }
        return model.syncedAt.map { "Last synced \($0.formatted(date: .omitted, time: .shortened))" } ?? "Syncs as you work"
    }

    private func footnote(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
    }
}

import AppKit
import BurnBarCore
import SwiftUI

/// The real Settings window. NOT the stock SwiftUI `Settings` scene — that one
/// is tiny and macOS decides which screen it appears on (the exact complaint).
/// This is our own NSWindow: 720×520, centered on the screen the mouse is on,
/// reused across opens, floating above the popover flow.
@MainActor
enum SettingsWindow {
    private static var window: NSWindow?
    private static var requestedPane: SettingsRootView.Pane?

    static let paneNotification = Notification.Name("whoburnedmore.settings.pane")

    static func takeRequestedPane() -> SettingsRootView.Pane? {
        defer { requestedPane = nil }
        return requestedPane
    }

    static func show(model: AppModel, settings: SettingsStore, pane: SettingsRootView.Pane? = nil) {
        NSApp.activate(ignoringOtherApps: true)
        if let window {
            if let pane {
                requestedPane = pane
                NotificationCenter.default.post(name: paneNotification, object: pane.rawValue)
            }
            center(window)
            window.makeKeyAndOrderFront(nil)
            return
        }
        let updates = UpdateController.shared
        let hosting = NSHostingController(rootView: SettingsRootView(pane: pane)
            .environmentObject(model)
            .environmentObject(settings)
            .environmentObject(updates))
        hosting.sizingOptions = []  // see DebugWindow: sizing negotiation loops
        let w = NSWindow(contentViewController: hosting)
        w.title = "whoburnedmore Settings"
        w.styleMask = [.titled, .closable, .miniaturizable]
        w.setContentSize(NSSize(width: 720, height: 520))
        w.isReleasedWhenClosed = false
        w.level = .floating
        w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        center(w)
        w.makeKeyAndOrderFront(nil)
        window = w
        logFrame(w)
        WindowShot.arm { SettingsRootView(renderStatic: true)
            .environmentObject(model)
            .environmentObject(settings)
            .environmentObject(updates)
            .frame(width: 720, height: 520)
            .environment(\.colorScheme, .dark)
            .background(Color(red: 0.11, green: 0.11, blue: 0.125)) }
    }

    /// Center on the ACTIVE screen — the one containing the mouse pointer.
    private static func center(_ w: NSWindow) {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) }
            ?? NSScreen.main
        guard let vf = screen?.visibleFrame else {
            w.center()
            return
        }
        let size = w.frame.size
        w.setFrameOrigin(NSPoint(
            x: vf.midX - size.width / 2,
            y: vf.midY - size.height / 2
        ))
    }

    /// Verification aid: settings-shot.sh asserts the frame sits inside the
    /// active screen's visible frame.
    private static func logFrame(_ w: NSWindow) {
        guard let screen = w.screen ?? NSScreen.main else { return }
        let f = w.frame
        let v = screen.visibleFrame
        print(
            "settings-frame x=\(Int(f.origin.x)) y=\(Int(f.origin.y)) w=\(Int(f.width)) h=\(Int(f.height))",
            "screen x=\(Int(v.origin.x)) y=\(Int(v.origin.y)) w=\(Int(v.width)) h=\(Int(v.height))"
        )
        fflush(stdout) // the verification script tails this before the app exits
    }
}

// MARK: - Root view: sidebar + panes

struct SettingsRootView: View {
    enum Pane: String, CaseIterable {
        case general = "General"
        case menubar = "Menu bar"
        case popover = "Dashboard"
        case providers = "Providers"
        case notifications = "Notifications"
        case account = "Account"

        var icon: String {
            switch self {
            case .general: return "gearshape"
            case .menubar: return "menubar.rectangle"
            case .popover: return "rectangle.grid.1x2"
            case .providers: return "shippingbox"
            case .notifications: return "bell"
            case .account: return "person.crop.circle"
            }
        }
    }

    /// ImageRenderer (verification shots) can't lay out ScrollView contents —
    /// the static variant swaps it for a plain VStack.
    var renderStatic = false
    @State private var pane: Pane

    init(renderStatic: Bool = false, pane: Pane? = nil) {
        self.renderStatic = renderStatic
        _pane = State(initialValue: pane ?? Self.paneFromEnvironment())
    }

    /// Verification aid: preselect a pane for screenshots.
    private static func paneFromEnvironment() -> Pane {
        if ProcessInfo.processInfo.environment["BURNBAR_SETTINGS_PANE"]?.lowercased() == "popover" { return .popover }
        if let raw = ProcessInfo.processInfo.environment["BURNBAR_SETTINGS_PANE"],
           let p = Pane.allCases.first(where: { $0.rawValue.lowercased().replacingOccurrences(of: " ", with: "") == raw.lowercased() }) {
            return p
        }
        return .general
    }

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Pane.allCases, id: \.self) { p in
                    Button {
                        pane = p
                    } label: {
                        Label(p.rawValue, systemImage: p.icon)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                            .background(
                                pane == p ? Color.primary.opacity(0.1) : .clear,
                                in: RoundedRectangle(cornerRadius: 6)
                            )
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
                Text(bundleVersion.displayName)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .padding(.leading, 8)
            }
            .padding(10)
            .frame(width: 170)
            .background(.quaternary.opacity(0.3))

            Divider()

            if renderStatic {
                paneContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    paneContent
                }.id(pane)
            }
        }
        .frame(minWidth: 720, minHeight: 520)
        .onAppear {
            guard !renderStatic, let next = SettingsWindow.takeRequestedPane() else { return }
            pane = next
        }
        .onReceive(NotificationCenter.default.publisher(for: SettingsWindow.paneNotification)) { note in
            guard !renderStatic,
                  let raw = note.object as? String,
                  let next = Pane(rawValue: raw) else { return }
            pane = next
            _ = SettingsWindow.takeRequestedPane()
        }
    }

    private var bundleVersion: BundleVersionPresentation {
        BundleVersionPresentation(
            marketingVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            buildVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        )
    }

    private var paneContent: some View {
        Group {
            switch pane {
            case .general: GeneralPane()
            case .menubar: MenuBarPane()
            case .popover: PopoverPane()
            case .providers: ProvidersPane()
            case .notifications: NotificationsPane()
            case .account: AccountPane()
            }
        }
        .toggleStyle(CheckToggleStyle())
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Panes

private struct SectionHeader: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text.uppercased())
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.top, 8)
    }
}

struct GeneralPane: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore
    @EnvironmentObject private var updates: UpdateController
    @State private var launchAtLogin = LaunchAtLogin.isEnabled

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader("Startup")
            Toggle("Launch at login", isOn: $launchAtLogin)
                .onChange(of: launchAtLogin) { _, on in
                    LaunchAtLogin.set(on)
                    launchAtLogin = LaunchAtLogin.isEnabled
                }
            Text("Open whoburnedmore automatically when you sign in to this Mac.")
                .font(.caption).foregroundStyle(.secondary)

            SectionHeader("Updates")
            Toggle("Automatically check for updates", isOn: Binding(
                get: { updates.automaticallyChecksForUpdates },
                set: { updates.setAutomaticallyChecksForUpdates($0) }
            ))
            Toggle("Download and install updates automatically", isOn: Binding(
                get: { updates.automaticallyDownloadsUpdates },
                set: { updates.setAutomaticallyDownloadsUpdates($0) }
            ))
            .disabled(!updates.allowsAutomaticUpdates)
            Button("Check for Updates…") { updates.checkForUpdates() }
                .disabled(!updates.canCheckForUpdates)
            Text("Checks at most once per day. whoburnedmore asks before installing unless automatic updates are enabled.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            SectionHeader("Permissions")
            Toggle("Claude limits access", isOn: Binding(
                get: { settings.claudeLimitsEnabled },
                set: { enabled in Task { await model.setClaudeLimitsEnabled(enabled) } }
            ))
            Text("Reads the existing Claude Code credential from Keychain to fetch Claude's 5-hour and weekly limits.")
                .font(.caption).foregroundStyle(.secondary)
            Toggle("Notification permission", isOn: Binding(
                get: { settings.notificationsEnabled },
                set: { model.setNotificationsEnabled($0) }
            ))
            NotificationAccessHint()
            Text("Codex limits come from local session files.")
                .font(.caption).foregroundStyle(.secondary)

            SectionHeader("Refresh")
            HStack(spacing: 10) {
                Text("Limits polling")
                PillPicker(
                    options: [(60, "60s"), (120, "2 min"), (300, "5 min")],
                    selection: $settings.limitsRefreshSeconds
                )
            }
            Text("Local usage updates as files change. Claude limits also refresh on wake and when you open the dashboard.")
                .font(.caption).foregroundStyle(.secondary)

            SectionHeader("Leaderboard sync")
            Toggle("Keep my usage live on whoburnedmore.com", isOn: Binding(
                get: { settings.syncEnabled },
                set: { model.setLeaderboardSyncEnabled($0) }
            ))
            Text("Shares usage totals while you work, up to twice a minute. Turning this off stops leaderboard uploads and rank checks from this app. CLI sync is separate.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct MenuBarPane: View {
    @EnvironmentObject private var settings: SettingsStore

    /// Choose the source first so a Claude limit can never be mistaken for an
    /// overall or Codex limit.
    static let providerOptions: [(String, String)] = [
        ("all", "Overall"), ("claude", "Claude"), ("codex", "Codex"),
        ("cursor", "Cursor"), ("copilot", "Copilot"), ("gemini", "Gemini"),
    ]

    @ViewBuilder
    private func slotRow(
        _ title: String, metric: Binding<MenuBarMetric>, provider: Binding<String>,
        allowNone: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.callout.weight(.semibold))
            HStack(alignment: .bottom, spacing: 14) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Source").font(.caption2).foregroundStyle(.secondary)
                    Picker("", selection: provider) {
                        ForEach(Self.providerOptions, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    .labelsHidden()
                    .frame(width: 145)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text("Value").font(.caption2).foregroundStyle(.secondary)
                    Picker("", selection: metric) {
                        ForEach(MenuBarMetric.availableMetrics(for: provider.wrappedValue, allowNone: allowNone), id: \.self) {
                            Text($0.label(for: provider.wrappedValue)).tag($0)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 210)
                }
            }
        }
        .padding(10)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
        .onAppear {
            metric.wrappedValue = MenuBarMetric.normalized(metric.wrappedValue, for: provider.wrappedValue, allowNone: allowNone)
        }
        .onChange(of: provider.wrappedValue) { _, source in
            metric.wrappedValue = MenuBarMetric.normalized(metric.wrappedValue, for: source, allowNone: allowNone)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader("Your menu bar")
            Text("Keep it compact with one value, or show up to three. Choose the source and value for each item.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Picker("Items", selection: Binding(
                get: { settings.menuBarItemCount },
                set: { settings.setMenuBarItemCount($0) }
            )) {
                Text("Icon only").tag(0)
                Text("1 item").tag(1)
                Text("2 items").tag(2)
                Text("3 items").tag(3)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("menuBarItemCount")
            if settings.menuBarItemCount >= 1 {
                slotRow("Item 1", metric: $settings.metricSlot1, provider: $settings.metricProvider1, allowNone: false)
            }
            if settings.menuBarItemCount >= 2 {
                slotRow("Item 2", metric: $settings.metricSlot2, provider: $settings.metricProvider2, allowNone: false)
            }
            if settings.menuBarItemCount >= 3 {
                slotRow("Item 3", metric: $settings.metricSlot3, provider: $settings.metricProvider3, allowNone: false)
            }
            MenuBarPreviewLine()
            Text("Overall covers combined burn. Claude and Codex each use their own live 5-hour and weekly limits; Codex can also show credits. Provider names stay visible in the menu bar so the numbers are never ambiguous.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            SectionHeader("Coloring")
            Toggle("Tint amber/red when a limit passes the alert thresholds", isOn: $settings.tintThresholds)
            Text("Thresholds are configured in Notifications (currently \(Int(settings.warnThreshold))% / \(Int(settings.criticalThreshold))%).")
                .font(.caption).foregroundStyle(.secondary)

            SectionHeader("Dynamic Island hover")
            slotRow("Value revealed under the camera", metric: $settings.islandMetric, provider: $settings.islandMetricProvider, allowNone: true)
            Text("Move the pointer under the camera to reveal this value, then click to open whoburnedmore.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct PopoverPane: View {
    @EnvironmentObject private var settings: SettingsStore

    private let providers: [(String, String)] = [
        ("tightest", "Highest usage (auto)"), ("none", "Default order"),
        ("provider:claude", "Claude"), ("provider:codex", "Codex"),
        ("provider:cursor", "Cursor"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("Usage")
            Toggle("Today, last 7 days and daily chart", isOn: $settings.showBurn)
            Toggle("Active day streak", isOn: $settings.showStreak)
                .padding(.leading, 22).disabled(!settings.showBurn)
            Toggle("Today’s tools and model breakdown", isOn: $settings.showTools)
            Divider().padding(.vertical, 4)
            SectionHeader("Limits")
            Toggle("Usage windows and reset times", isOn: $settings.showLimits)
            Group {
                Toggle("Forecast when a limit is within reach", isOn: $settings.showForecast)
                Toggle("Anthropic and OpenAI service status", isOn: $settings.showStatusDot)
                HStack {
                    Text("Show first")
                    Picker("Show first", selection: $settings.primaryProvider) {
                        ForEach(providers, id: \.0) { Text($0.1).tag($0.0) }
                    }.labelsHidden().frame(width: 210)
                }
                Text("Each provider shows its most used window. Click a row for other windows and credits.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }.padding(.leading, 22).disabled(!settings.showLimits)
            Divider().padding(.vertical, 4)
            SectionHeader("Leaderboard")
            Toggle("Daily rank and leaderboard", isOn: $settings.showWbm)
            Toggle("Gap to the next rank", isOn: $settings.showRival)
                .padding(.leading, 22).disabled(!settings.showWbm)
            Text("Hiding the leaderboard leaves your sync choice unchanged. Manage sync in General.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct ProvidersPane: View {
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("Visible providers")
            Text("Choose which tools appear in the dashboard breakdown and limits.")
                .font(.caption).foregroundStyle(.secondary)
            Toggle("Claude Code", isOn: $settings.providerClaude)
            Toggle("Codex", isOn: $settings.providerCodex)
            Toggle("Cursor (and Grok Bot)", isOn: $settings.providerCursor)
            Toggle("Copilot", isOn: $settings.providerCopilot)
            Toggle("Gemini", isOn: $settings.providerGemini)
            Toggle("Cline / Roo / Continue", isOn: $settings.providerVscode)
            Toggle("Other tools (OpenCode, Amp, Kimi and more)", isOn: $settings.providerLongtail)
            Text("Hidden tools still count toward totals, the chart and top models. Local collection continues.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct NotificationAccessHint: View {
    @EnvironmentObject private var model: AppModel
    var body: some View {
        if model.notificationsDenied {
            Text("Allow whoburnedmore in System Settings → Notifications, then try again.")
                .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct NotificationsPane: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader("Permission")
            Toggle("Allow whoburnedmore notifications", isOn: Binding(
                get: { settings.notificationsEnabled },
                set: { model.setNotificationsEnabled($0) }
            ))

            NotificationAccessHint()
            SectionHeader("Limit alerts")
            Toggle("Alert at thresholds", isOn: $settings.notifyThresholds)
                .disabled(!settings.notificationsEnabled)
            HStack(spacing: 10) {
                Text("Warn at")
                PillPicker(
                    options: [60.0, 70, 75, 80, 85].map { ($0, "\(Int($0))%") },
                    selection: $settings.warnThreshold
                )
            }
            .disabled(!settings.notificationsEnabled || !settings.notifyThresholds)
            HStack(spacing: 10) {
                Text("Critical at")
                PillPicker(
                    options: [85.0, 90, 95, 98].map { ($0, "\(Int($0))%") },
                    selection: $settings.criticalThreshold
                )
            }
            .disabled(!settings.notificationsEnabled || !settings.notifyThresholds)
            Toggle("\"You're back\" when a window resets", isOn: $settings.notifyReset)
                .disabled(!settings.notificationsEnabled)
            Toggle("Alert when Claude may reach its limit within 30 minutes", isOn: $settings.notifyForecast)
                .disabled(!settings.notificationsEnabled)

            SectionHeader("whoburnedmore")
            Toggle("Someone overtakes me on the daily board", isOn: $settings.notifyOvertaken)
                .disabled(!settings.notificationsEnabled)
            HStack(spacing: 10) {
                Toggle("Daily digest at", isOn: $settings.digestEnabled)
                PillPicker(
                    options: [18, 19, 20, 21, 22].map { ($0, "\($0):00") },
                    selection: $settings.digestHour
                )
                .disabled(!settings.digestEnabled)
            }
            .disabled(!settings.notificationsEnabled)
            Text("Sent in your local time zone.").font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct AccountPane: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader("whoburnedmore.com")
            switch model.wbmState {
            case .ready(let profile):
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    Text("Connected as @\(profile.handle)").fontWeight(.medium)
                    if let rank = profile.rank { Text("#\(rank)").foregroundStyle(.secondary) }
                }
                HStack {
                    Button("Open my profile ↗") {
                        if let url = WbmClient.profileURL() { NSWorkspace.shared.open(url) }
                    }
                    Button(settings.showWbm ? "Hide on dashboard" : "Show on dashboard") { settings.showWbm.toggle() }
                }
            case .offline(let handle):
                Label("Connected as @\(handle) — site unreachable right now", systemImage: "wifi.slash")
                    .foregroundStyle(.secondary)
            case .signedInSyncOff(let handle):
                Label(WbmClient.signedInTitle(handle), systemImage: "person.crop.circle.badge.checkmark")
                if settings.syncEnabled {
                    Text("Leaderboard sync is on.")
                        .foregroundStyle(.secondary)
                } else {
                    Text("Leaderboard sync is off. Turn it on to show your rank.")
                        .foregroundStyle(.secondary)
                    Button("Turn on leaderboard sync") {
                        model.setLeaderboardSyncEnabled(true)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.orange)
                }
            case .noAccount:
                if model.signInCleared {
                    Text("Your sign-in was cleared after the server rejected it. Reconnect to sync your leaderboard again.")
                        .foregroundStyle(.secondary)
                } else {
                    Text("Connect to share usage totals and see your rank. Local tracking works without an account.")
                        .foregroundStyle(.secondary)
                }
                ConnectButton(title: model.signInCleared ? "Reconnect" : "Connect and enable sync")
            }
        }
    }
}

struct ConnectButton: View {
    var title: String = "Connect and enable sync"
    @EnvironmentObject private var model: AppModel
    @StateObject private var flow = DeviceFlow()

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            switch flow.state {
            case .idle:
                Button(title) { begin() }
                    .buttonStyle(.borderedProminent).tint(.orange)
            case .starting:
                HStack {
                    ProgressView().controlSize(.small)
                    Text("Opening sign-in…")
                    Button("Cancel") { flow.cancel() }
                }
            case .waiting(let code):
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Approve in your browser — code ") + Text(code).bold()
                }
                Button("Cancel") { flow.cancel() }
            case .connected(let handle):
                Label("Connected as @\(handle)", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                    .task {
                        model.setLeaderboardSyncEnabled(true)
                        model.signInCleared = false
                        await model.refreshRemote()
                    }
            case .failed(let reason):
                Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                Button("Try again") { begin() }
            }
        }
    }

    /// A stored token is already a sign-in. Turn sync on instead of opening
    /// another browser device flow. If sync is already on and we still landed
    /// here, the stored sign-in isn't usable, so run the real sign-in.
    private func begin() {
        if WbmClient.hasCliToken() && !model.settings.syncEnabled {
            model.setLeaderboardSyncEnabled(true)
            return
        }
        flow.start()
    }
}

/// Live preview of the composed status-item text, right inside Settings.
struct MenuBarPreviewLine: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var settings: SettingsStore

    var body: some View {
        HStack(spacing: 6) {
            Text("Preview:").font(.caption).foregroundStyle(.secondary)
            MenuBarLabel(text: model.menuBarText, state: model.meterState)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 5))
        }
        .padding(.top, 2)
    }
}

/// SMAppService wrapper (kept tiny so panes stay testable).
import ServiceManagement

enum LaunchAtLogin {
    static var isEnabled: Bool { SMAppService.mainApp.status == .enabled }
    static func set(_ on: Bool) {
        if on { try? SMAppService.mainApp.register() } else { try? SMAppService.mainApp.unregister() }
    }
}

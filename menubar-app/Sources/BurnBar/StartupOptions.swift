import AppKit
import BurnBarCore
import ServiceManagement
import SwiftUI

struct StartupOptions: View {
    @ObservedObject private var login = LoginItem.shared
    @ObservedObject private var updates = UpdateController.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if login.status == .requiresApproval {
                HStack {
                    Label("Launch at login needs approval", systemImage: "exclamationmark.circle")
                        .font(.headline)
                    Spacer()
                    Button("Cancel request") { login.setEnabled(false) }
                }
                Text("Allow whoburnedmore in Login Items to finish setup.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                Toggle("Launch at login", isOn: Binding(
                    get: { login.status == .enabled },
                    set: { login.setEnabled($0) }
                )).font(.headline).toggleStyle(CheckToggleStyle())
                Text("Start tracking in the menu bar when you sign in to this Mac.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            if let failure = login.failure {
                Text("Couldn’t change login settings. \(failure)")
                    .font(.callout).foregroundStyle(.orange)
            }
            if login.status == .requiresApproval || login.failure != nil {
                Button("Open Login Items…") { SMAppService.openSystemSettingsLoginItems() }
            }
            Divider()
            HStack {
                Text("App updates").font(.headline)
                Spacer()
                PillPicker(
                    options: [(.manual, "Manual"), (.askFirst, "Ask first"), (.automatic, "Automatic")],
                    selection: Binding(get: { updates.mode }, set: { updates.select($0) })
                )
                .accessibilityElement(children: .contain)
                .accessibilityLabel("App updates")
            }
            Text(explanation).font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .onAppear { login.refresh() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in login.refresh() }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { _ in login.refresh() }
    }

    private var explanation: String {
        switch updates.mode {
        case .manual: return "Check for updates yourself in Settings → General."
        case .askFirst: return "Check daily and ask before installing. Choose Automatic to install on quit."
        case .automatic: return "Check daily, download signed updates and install when you quit."
        }
    }
}

struct DashboardReminders: View {
    @ObservedObject private var login = LoginItem.shared
    @ObservedObject private var updates = UpdateController.shared
    @EnvironmentObject private var settings: SettingsStore
    let openSetup: () -> Void

    var body: some View {
        Group {
            if let version = updates.availableVersion, updates.canCheckForUpdates {
                Button { updates.checkForUpdates() } label: {
                    Label("Review update to \(version)", systemImage: "arrow.down.circle")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else if settings.onboardingDone && !settings.startupSetupReviewed &&
                        (login.status != .enabled || updates.mode != .automatic) {
                HStack(spacing: 8) {
                    Image(systemName: "slider.horizontal.3")
                    Text(invitation).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button("Set up", action: openSetup).fontWeight(.semibold)
                    Button { settings.startupSetupReviewed = true } label: {
                        Image(systemName: "xmark").frame(width: 22, height: 22)
                    }
                    .help("Dismiss setup reminder").accessibilityLabel("Dismiss setup reminder")
                }
            }
        }
        .font(.callout).buttonStyle(.plain).foregroundStyle(.orange)
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
        .padding(.horizontal, 16).padding(.top, 10)
        .onAppear { login.refresh() }
    }

    private var invitation: String {
        if login.status == .requiresApproval { return "Approve launch at login" }
        if login.status == .enabled { return "Install updates automatically" }
        if updates.mode == .automatic { return "Launch at login" }
        return "Launch at login and auto-update"
    }
}

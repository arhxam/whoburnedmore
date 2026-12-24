import Combine
import Sparkle

/// Sparkle, reduced to one choice: install updates automatically, or ask first.
@MainActor
final class UpdateController: ObservableObject {
    @Published private(set) var canCheck = false
    @Published private(set) var installsAutomatically = false
    /// Set while a scheduled check has an update waiting for the user.
    @Published private(set) var availableVersion: String?

    private let reminder = UpdateReminder()
    private let controller: SPUStandardUpdaterController

    init() {
        controller = SPUStandardUpdaterController(
            startingUpdater: ProcessInfo.processInfo.environment["BURNBAR_DISABLE_UPDATES"] != "1",
            updaterDelegate: nil,
            userDriverDelegate: reminder
        )
        reminder.show = { [weak self] in self?.availableVersion = $0 }
        controller.updater.publisher(for: \.canCheckForUpdates).assign(to: &$canCheck)
        controller.updater.publisher(for: \.automaticallyDownloadsUpdates).assign(to: &$installsAutomatically)
    }

    func setInstallsAutomatically(_ enabled: Bool) {
        // Sparkle only permits automatic downloads while checks are on.
        controller.updater.automaticallyChecksForUpdates = true
        controller.updater.automaticallyDownloadsUpdates = enabled
    }

    func check() { controller.checkForUpdates(nil) }
}

/// A menu bar app has no Dock badge, so scheduled updates show up as a row in
/// the dashboard. Sparkle still runs the update dialog itself.
private final class UpdateReminder: NSObject, SPUStandardUserDriverDelegate {
    var show: (@MainActor (String?) -> Void)?
    var supportsGentleScheduledUpdateReminders: Bool { true }

    func standardUserDriverWillHandleShowingUpdate(
        _ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState
    ) {
        guard !state.userInitiated else { return }
        let version = update.displayVersionString
        MainActor.assumeIsolated { show?(version) }
    }

    func standardUserDriverWillFinishUpdateSession() {
        MainActor.assumeIsolated { show?(nil) }
    }
}

import BurnBarCore
import Combine
import Foundation
import Sparkle

@MainActor
final class UpdateController: ObservableObject {
    static let shared = UpdateController(startingUpdater: shouldStartUpdater)

    @Published private(set) var canCheckForUpdates = false
    @Published private(set) var automaticallyChecksForUpdates = false
    @Published private(set) var automaticallyDownloadsUpdates = false
    @Published private(set) var lastCheck: Date?
    @Published private(set) var availableVersion: String?
    private let reminder = UpdateReminder()

    private let controller: SPUStandardUpdaterController
    private var observations = Set<AnyCancellable>()

    private init(startingUpdater: Bool) {
        let controller = SPUStandardUpdaterController(
            startingUpdater: startingUpdater,
            updaterDelegate: nil,
            userDriverDelegate: reminder
        )
        self.controller = controller
        reminder.show = { [weak self] version in self?.availableVersion = version }

        let updater = controller.updater
        updater.publisher(for: \SPUUpdater.canCheckForUpdates)
            .removeDuplicates()
            .sink { [weak self] value in self?.canCheckForUpdates = value }
            .store(in: &observations)
        updater.publisher(for: \SPUUpdater.automaticallyChecksForUpdates)
            .removeDuplicates()
            .sink { [weak self] value in self?.automaticallyChecksForUpdates = value }
            .store(in: &observations)
        updater.publisher(for: \SPUUpdater.automaticallyDownloadsUpdates)
            .removeDuplicates()
            .sink { [weak self] value in self?.automaticallyDownloadsUpdates = value }
            .store(in: &observations)
        updater.publisher(for: \SPUUpdater.lastUpdateCheckDate)
            .removeDuplicates()
            .sink { [weak self] value in self?.lastCheck = value }
            .store(in: &observations)
    }

    private var preferences: UpdatePreferences {
        UpdatePreferences(
            automaticallyChecksForUpdates: automaticallyChecksForUpdates,
            automaticallyDownloadsUpdates: automaticallyDownloadsUpdates
        )
    }

    var mode: UpdatePreferences.Mode { preferences.mode }

    func select(_ mode: UpdatePreferences.Mode) {
        var next = preferences
        next.select(mode)
        let updater = controller.updater
        // Sparkle only permits automatic downloads while checks are on.
        if !next.automaticallyDownloadsUpdates { updater.automaticallyDownloadsUpdates = false }
        updater.automaticallyChecksForUpdates = next.automaticallyChecksForUpdates
        if next.automaticallyDownloadsUpdates { updater.automaticallyDownloadsUpdates = true }
    }

    func checkForUpdates() {
        controller.checkForUpdates(nil)
    }

    private static var shouldStartUpdater: Bool {
        let environment = ProcessInfo.processInfo.environment
        if environment["BURNBAR_DISABLE_UPDATES"] == "1" { return false }
        return environment["BURNBAR_SHOT_PATH"] == nil
            && environment["BURNBAR_ISLAND_SCREENSHOT"] == nil
            && environment["BURNBAR_SHOT_MENUBAR"] == nil
    }
}

/// Menu-bar apps have no Dock badge. Surface scheduled updates in the
/// dashboard while keeping Sparkle in charge of the actual update dialog.
@MainActor
private final class UpdateReminder: NSObject, @preconcurrency SPUStandardUserDriverDelegate {
    var show: ((String?) -> Void)?
    var supportsGentleScheduledUpdateReminders: Bool { true }

    func standardUserDriverWillHandleShowingUpdate(
        _ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState
    ) {
        if !state.userInitiated { show?(update.displayVersionString) }
    }

    func standardUserDriverWillFinishUpdateSession() {
        show?(nil)
    }
}

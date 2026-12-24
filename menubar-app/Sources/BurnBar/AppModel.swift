import AppKit
import BurnBarCore
import os

/// Everything the menu bar, dashboard and settings show. Usage comes from the
/// sidecar; Claude's limits and the leaderboard are polled once a minute.
@MainActor
final class AppModel: ObservableObject {
    private let log = Logger(subsystem: "com.whoburnedmore.burnbar", category: "model")
    let settings: SettingsStore

    // Usage
    @Published private(set) var summary: Summary?
    @Published private(set) var limits: [UsageLimit] = []
    @Published private(set) var collecting = false
    @Published private(set) var collectionFailed = false
    @Published private(set) var updatedAt: Date?
    /// Why Claude's limits are missing although they are switched on.
    @Published private(set) var claudeProblem: String?
    @Published private(set) var notificationsDenied = false

    // Leaderboard
    @Published private(set) var account: Account = .none
    @Published private(set) var leaderboardOffline = false
    @Published private(set) var syncing = false
    @Published private(set) var syncProblem: String?
    @Published private(set) var syncedAt: Date?
    /// The server rejected the stored sign-in and the sidecar cleared it.
    @Published private(set) var signInExpired = false

    private let sidecar = SidecarClient()
    private let claudeClient = ClaudeUsageClient()
    private let leaderboard = WbmClient()
    private let notifier = Notifier()
    private var claude: ClaudeUsage?
    private var codex: CodexLimits?
    private var cursor: CursorLimits?
    private var alerts = LimitAlerts()
    private var started = false
    private var pollTask: Task<Void, Never>?
    private var wakeObserver: NSObjectProtocol?
    private var polledAt: Date?
    private var polling = false
    /// Upload at most twice a minute while totals keep changing. A throttle, not
    /// a debounce, so a long agent turn can't postpone the update until it ends.
    private var throttle = LiveSyncThrottle(minimumInterval: 30)
    private var syncTimer: Task<Void, Never>?
    /// Bumped when an in-flight sync no longer matters (switched off, quit).
    private var syncGeneration = 0

    init(settings: SettingsStore) {
        self.settings = settings
        account = WbmClient.storedAccount()
    }

    var highestLimit: Double? { limits.map(\.percent).max() }
    var menuBarText: String? { settings.menuBarValue.text(today: summary?.today, highestLimit: highestLimit) }

    // MARK: lifecycle

    func start() {
        guard !started else { return }
        started = true
        sidecar.onEvent = { [weak self] in self?.handle($0) }
        sidecar.start()
        if settings.notificationsEnabled { requestNotifications() }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.poll()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refresh()
                await self?.syncNow()
            }
        }
    }

    func stop() {
        started = false
        syncGeneration += 1
        pollTask?.cancel()
        syncTimer?.cancel()
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        sidecar.stop()
    }

    func refresh() {
        sidecar.requestRefresh()
        Task { await poll() }
    }

    /// Opening the dashboard refreshes only what is stale, after it has appeared.
    func refreshIfStale() {
        if let polledAt, Date().timeIntervalSince(polledAt) < 30 { return }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            await self?.poll()
        }
    }

    private func poll() async {
        guard !polling else { return }
        polling = true
        defer {
            polling = false
            polledAt = Date()
        }
        // The Keychain read can wait on a system prompt; don't let it hold back
        // the leaderboard.
        async let claude: Void = refreshClaudeLimits()
        await refreshLeaderboard()
        await claude
        updateLimits() // a window may have reset since the last report
    }

    // MARK: usage

    private func handle(_ event: SidecarEvent) {
        switch event {
        case .snapshot(let incoming):
            summary = incoming
            collectionFailed = false
            updatedAt = Date()
            syncIfDue()
        case .limits(let incoming):
            // A read that found nothing is not a reset: keep the last report.
            if incoming.codex.present { codex = incoming.codex }
            if let latest = incoming.cursor, latest.present { cursor = latest }
            updateLimits()
        case .status(let busy, let finishedAt, let error):
            if collecting != busy { collecting = busy }
            guard !busy else { return }
            if collectionFailed != (error != nil) { collectionFailed = error != nil }
            if let error { log.warning("collector: \(error)") }
            else if let date = Formatters.parseISO(finishedAt) { updatedAt = date }
        case .syncResult, .unknown:
            break
        }
    }

    // MARK: limits

    func setClaudeLimitsEnabled(_ enabled: Bool) {
        settings.claudeLimitsEnabled = enabled
        claude = nil
        claudeProblem = nil
        updateLimits()
        if enabled { Task { await refreshClaudeLimits() } }
    }

    private func refreshClaudeLimits() async {
        guard settings.claudeLimitsEnabled, let result = await claudeClient.fetch(),
              settings.claudeLimitsEnabled else { return }
        switch result {
        case .success(let usage):
            claude = usage
            claudeProblem = nil
        case .failure(let problem):
            // One failed poll keeps the last numbers on screen.
            if claude == nil { claudeProblem = problem.message }
        }
        updateLimits()
    }

    private func updateLimits() {
        let latest = UsageLimit.all(claude: claude, codex: codex, cursor: cursor)
        let due = alerts.feed(latest)
        if settings.notificationsEnabled { due.forEach(notifier.deliver) }
        if latest != limits { limits = latest }
    }

    func setNotificationsEnabled(_ enabled: Bool) {
        settings.notificationsEnabled = enabled
        notificationsDenied = false
        if enabled { requestNotifications() }
    }

    private func requestNotifications() {
        notifier.requestPermission { [weak self] granted in
            guard let self, self.settings.notificationsEnabled else { return }
            self.notificationsDenied = !granted
            if !granted { self.settings.notificationsEnabled = false }
        }
    }

    // MARK: leaderboard

    /// Sharing covers both directions: when it is off, nothing is sent to
    /// whoburnedmore.com and nothing is asked from it.
    func setSyncEnabled(_ enabled: Bool) {
        settings.syncEnabled = enabled
        syncProblem = nil
        if enabled {
            signInExpired = false
            account = WbmClient.storedAccount()
            Task {
                await syncNow()
                await refreshLeaderboard()
            }
        } else {
            syncGeneration += 1
            syncing = false
            syncTimer?.cancel()
            sidecar.cancelSyncs()
            account = WbmClient.storedAccount()
        }
    }

    private func refreshLeaderboard() async {
        guard settings.syncEnabled, !signInExpired else { return }
        let latest = await leaderboard.fetch()
        // Sharing may have been switched off, or the sign-in rejected, meanwhile.
        guard settings.syncEnabled, !signInExpired else { return }
        leaderboardOffline = latest == nil
        // Offline keeps the last standing on screen.
        if let latest { account = latest }
    }

    /// Reread every tool and upload.
    func syncNow() async {
        if let tokens = summary?.today.totalTokens { throttle.observe(tokens: tokens) }
        _ = throttle.beginIfDue()
        await sync(full: true)
    }

    private func syncIfDue() {
        syncTimer?.cancel()
        guard started, settings.syncEnabled, !syncing, let tokens = summary?.today.totalTokens else { return }
        throttle.observe(tokens: tokens)
        guard let delay = throttle.nextAttemptDelay() else { return }
        syncTimer = Task { [weak self] in
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            guard !Task.isCancelled, let self, self.throttle.beginIfDue() != nil else { return }
            // Not a child of this timer: the next snapshot cancels the timer.
            Task { await self.sync(full: false) }
        }
    }

    private func sync(full: Bool) async {
        guard settings.syncEnabled, !syncing else { return }
        let tokens = summary?.today.totalTokens
        let generation = syncGeneration
        syncing = true
        let outcome = await sidecar.requestSync(full: full)
        guard generation == syncGeneration else { return }
        syncing = false
        if let outcome, outcome.code == 0 {
            if let tokens { throttle.markSynced(tokens: tokens) }
            syncProblem = nil
            signInExpired = false
            syncedAt = Date()
            await refreshLeaderboardAfterSync()
        } else {
            reportSyncFailure(outcome?.error)
        }
        syncIfDue()
    }

    /// The board is cached for a moment after an upload: look once more if it
    /// hasn't changed yet.
    private func refreshLeaderboardAfterSync() async {
        let before = account.standing?.generatedAt
        await refreshLeaderboard()
        guard let before, account.standing?.generatedAt == before else { return }
        try? await Task.sleep(for: .seconds(1))
        await refreshLeaderboard()
    }

    private func reportSyncFailure(_ error: String?) {
        switch error {
        case "unauthorized":
            signInExpired = true
            account = .none
            syncProblem = nil
        case "not-connected":
            account = .none
            syncProblem = nil
        case "no-usage":
            syncProblem = nil
        default:
            syncProblem = "Couldn’t update the leaderboard"
            throttle.markFailed()
        }
        log.error("sync failed: \(error ?? "collector unavailable")")
    }
}

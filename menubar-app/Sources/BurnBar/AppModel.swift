import AppKit
import BurnBarCore
import Foundation
import os

@MainActor
final class AppModel: ObservableObject {
    enum LeaderboardSyncState: Equatable {
        case off
        case waiting
        case syncing
        case synced(Date)
        case failed(String)
    }

    private let log = Logger(subsystem: "com.whoburnedmore.burnbar", category: "model")

    @Published var summary: Summary?
    /// Tokens observed burning within the current 5h window (SessionMeter).
    @Published var sessionTokens: Int = 0
    private var sessionMeter = SessionMeter()
    @Published var codexLimits: CodexLimits?
    @Published var cursorLimits: CursorLimits?
    @Published var claudeState: ClaudeUsageState = .unavailable(reason: "starting…")
    @Published var claudeForecastHit: Date?
    @Published var wbmState: WbmState = .noAccount
    /// A sync ended `unauthorized` after the sidecar cleared the stored sign-in.
    @Published var signInCleared = false
    @Published var leaderboardSyncState: LeaderboardSyncState
    @Published var anthropicStatus: StatusPageState?
    @Published var openaiStatus: StatusPageState?
    @Published var streakDays: Int = 0
    @Published var collecting = false
    @Published private(set) var collectionFailed = false
    @Published private(set) var notificationsDenied = false
    var collectionState: CollectionState {
        CollectionState(hasSnapshot: summary != nil, partial: summary?.partial == true,
                        collecting: collecting, failed: collectionFailed)
    }
    @Published var lastUpdatedAt: Date?

    let settings: SettingsStore

    private let sidecar = SidecarClient()
    private let claude = ClaudeUsageClient()
    private let wbm = WbmClient()
    private let notifier = Notifier()
    private var codexEdge = ConfigurableAlertEdge()
    private var claudeEdge = ConfigurableAlertEdge()
    private var claudeSamples: [PercentSample] = []
    private var forecastAlarm = ForecastAlarm()
    private var pollTask: Task<Void, Never>?
    private var statusTask: Task<Void, Never>?
    private var digestTask: Task<Void, Never>?
    private var syncTask: Task<Void, Never>?
    private var activeSyncProcess: Process?
    /// Bumped whenever an in-flight upload is abandoned (sync turned off, quit).
    private var syncGeneration = 0
    private var lastRemoteRefreshAt: Date?
    private var remoteRefreshInFlight = false
    /// Upload at most twice a minute while local totals keep changing. This is
    /// a fixed-window throttle, so a long agent turn cannot defer the website
    /// update until the turn ends.
    private var liveSyncThrottle = LiveSyncThrottle(minimumInterval: 30)
    private var wakeObserver: NSObjectProtocol?
    private var started = false

    init(settings: SettingsStore) {
        self.settings = settings
        leaderboardSyncState = settings.syncEnabled ? .waiting : .off
        if !settings.syncEnabled {
            wbmState = WbmClient.accountStateForDisabledSync()
        }
    }

    // MARK: derived state

    /// The tightest window across ENABLED providers.
    var worstPercent: Double? {
        var percents: [Double] = []
        if settings.providerClaude, case .ready(let usage) = claudeState {
            if let window = usage.fiveHour,
               let p = Self.effectiveWindow(window.utilization, window.resetsAt).percent { percents.append(p) }
            if let window = usage.sevenDay,
               let p = Self.effectiveWindow(window.utilization, window.resetsAt).percent { percents.append(p) }
            // Only the scoped limits the popover actually surfaces — otherwise the
            // menu bar could tint red for a limit the user can't see anywhere.
            percents.append(contentsOf: usage.scoped
                .filter { $0.kind == "weekly_scoped" && $0.modelName != nil }
                .compactMap { Self.effectiveWindow($0.percent, $0.resetsAt).percent })
        }
        if settings.providerCodex, let c = codexLimits {
            if let window = c.primary,
               let p = Self.effectiveWindow(window.usedPercent, window.resetsAt).percent { percents.append(p) }
            if let window = c.secondary,
               let p = Self.effectiveWindow(window.usedPercent, window.resetsAt).percent { percents.append(p) }
        }
        if settings.providerCursor, let cursor = cursorLimits,
           let p = Self.effectiveWindow(cursor.planPercent, cursor.renewsAt).percent { percents.append(p) }
        return percents.max()
    }

    var sessionPercent: Double? {
        guard case .ready(let usage) = claudeState else { return nil }
        guard let window = usage.fiveHour else { return nil }
        return Self.effectiveWindow(window.utilization, window.resetsAt).percent
    }

    var sessionReset: Date? {
        guard case .ready(let usage) = claudeState else { return nil }
        guard let window = usage.fiveHour else { return nil }
        return Self.effectiveWindow(window.utilization, window.resetsAt).reset
    }

    var meterState: MeterState {
        guard settings.tintThresholds else { return .normal }
        guard let p = worstPercent else { return .normal }
        if p >= settings.criticalThreshold { return .critical }
        if p >= settings.warnThreshold { return .amber }
        return .normal
    }

    var weeklyPercent: Double? {
        guard case .ready(let usage) = claudeState else { return nil }
        guard let window = usage.sevenDay else { return nil }
        return Self.effectiveWindow(window.utilization, window.resetsAt).percent
    }

    var weeklyReset: Date? {
        guard case .ready(let usage) = claudeState else { return nil }
        guard let window = usage.sevenDay else { return nil }
        return Self.effectiveWindow(window.utilization, window.resetsAt).reset
    }

    private static func effectiveWindow(
        _ percent: Double?, _ resetAt: String?, now: Date = Date()
    ) -> (percent: Double?, reset: Date?) {
        let reset = Formatters.parseISO(resetAt)
        return (
            Formatters.effectiveLimitPercent(percent, resetAt: reset, now: now),
            Formatters.futureReset(reset, now: now)
        )
    }

    /// Whether to inject the full 5-provider demo stack (screenshots / preview).
    private let demoLimits = ProcessInfo.processInfo.environment["BURNBAR_DEMO_LIMITS"] == "1"

    /// Unified per-provider limits for the popover rings + detail rows, filtered
    /// by the Settings provider toggles. Each provider contributes ITS metrics
    /// (Claude: 5h + weekly + per-model; Codex: 5h + weekly + credits; …).
    var providerLimits: [ProviderLimit] {
        if demoLimits {
            return ProviderLimits.demo().filter { providerLimitEnabled($0.id) }
        }
        var out: [ProviderLimit] = []

        if settings.providerClaude, case .ready(let usage) = claudeState {
            var m: [ProviderMetric] = []
            if let fh = usage.fiveHour {
                let window = Self.effectiveWindow(fh.utilization, fh.resetsAt)
                m.append(.init(id: "c5", label: "5h window", percent: window.percent,
                               reset: window.reset, forecast: claudeForecastHit))
            }
            if let wk = usage.sevenDay {
                let window = Self.effectiveWindow(wk.utilization, wk.resetsAt)
                m.append(.init(id: "cw", label: "weekly", percent: window.percent,
                               reset: window.reset))
            }
            for s in usage.scoped where s.kind == "weekly_scoped" && s.modelName != nil {
                let window = Self.effectiveWindow(s.percent, s.resetsAt)
                m.append(.init(id: "cs-\(s.modelName!)", label: "\(s.modelName!) weekly",
                               percent: window.percent, reset: window.reset))
            }
            if !m.isEmpty { out.append(.init(id: "claude", name: "Claude", metrics: m)) }
        }

        if settings.providerCodex, let codex = codexLimits, codex.present {
            var m: [ProviderMetric] = []
            if let p = codex.primary {
                let window = Self.effectiveWindow(p.usedPercent, p.resetsAt)
                m.append(.init(id: "x-p", label: p.label, percent: window.percent,
                               reset: window.reset,
                               forecast: Formatters.parseISO(p.forecastHitAt)))
            }
            if let s = codex.secondary {
                let window = Self.effectiveWindow(s.usedPercent, s.resetsAt)
                m.append(.init(id: "x-s", label: s.label, percent: window.percent,
                               reset: window.reset))
            }
            if let bal = codex.creditsBalance {
                m.append(.init(id: "x-c", label: "credits", percent: nil, note: "\(bal) left"))
            }
            if m.isEmpty {
                m.append(.init(id: "x-plan", label: codex.planType ?? "active",
                               percent: nil, note: "no window pressure"))
            }
            out.append(.init(id: "codex", name: "Codex", metrics: m))
        }

        if settings.providerCursor, let cursor = cursorLimits, cursor.present {
            let window = Self.effectiveWindow(cursor.planPercent, cursor.renewsAt)
            out.append(.init(id: "cursor", name: "Cursor", metrics: [
                .init(id: "u", label: "plan usage", percent: window.percent,
                      reset: window.reset),
            ]))
        }

        return out
    }

    /// Display name for a tool id ("cline" → "Cline", "opencode" → "opencode").
    static func prettyProvider(_ id: String) -> String {
        switch id {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "cursor": return "Cursor"
        case "copilot": return "Copilot"
        case "gemini": return "Gemini"
        case "cline": return "Cline"
        case "roo": return "Roo"
        case "continue": return "Continue"
        case "grok": return "Grok Build"
        case "grokbot": return "Grok Bot"
        default: return id
        }
    }

    /// Per-provider numbers for provider-scoped menu-bar slots.
    var byProviderStats: [String: MenuBarMetric.ProviderStats] {
        var out: [String: MenuBarMetric.ProviderStats] = [:]
        for t in summary?.byToolToday ?? [] {
            var s = out[t.tool.lowercased()] ?? .init()
            s.todayTokens = t.tokens
            s.todayCost = t.costUSD
            out[t.tool.lowercased()] = s
        }
        if case .ready(let u) = claudeState {
            var s = out["claude"] ?? .init()
            if let fiveHour = u.fiveHour {
                let window = Self.effectiveWindow(fiveHour.utilization, fiveHour.resetsAt)
                s.sessionPercent = window.percent
                s.sessionReset = window.reset
            }
            if let sevenDay = u.sevenDay {
                let window = Self.effectiveWindow(sevenDay.utilization, sevenDay.resetsAt)
                s.weeklyPercent = window.percent
                s.weeklyReset = window.reset
            }
            s.sessionTokens = sessionTokens
            out["claude"] = s
        }
        if let c = codexLimits, c.present {
            var s = out["codex"] ?? .init()
            if let primary = c.primary {
                let window = Self.effectiveWindow(primary.usedPercent, primary.resetsAt)
                s.sessionPercent = window.percent
                s.sessionReset = window.reset
            }
            if let secondary = c.secondary {
                let window = Self.effectiveWindow(secondary.usedPercent, secondary.resetsAt)
                s.weeklyPercent = window.percent
                s.weeklyReset = window.reset
            }
            s.creditsRemaining = c.creditsBalance
            out["codex"] = s
        }
        if let cu = cursorLimits, cu.present {
            var s = out["cursor"] ?? .init()
            let window = Self.effectiveWindow(cu.planPercent, cu.renewsAt)
            s.sessionPercent = window.percent
            s.sessionReset = window.reset
            out["cursor"] = s
        }
        return out
    }

    /// The optional hero provider (Settings → Menu bar → Primary).
    var heroProvider: ProviderLimit? {
        ProviderLimits.hero(from: providerLimits,
                            choice: PrimaryChoice(rawValue: settings.primaryProvider))
    }

    func providerLimitEnabled(_ id: String) -> Bool {
        switch id {
        case "claude": return settings.providerClaude
        case "codex": return settings.providerCodex
        case "cursor": return settings.providerCursor
        case "copilot": return settings.providerCopilot
        case "gemini": return settings.providerGemini
        default: return true
        }
    }

    private var metricInputs: MenuBarMetric.Inputs {
        .init(
            summary: summary,
            worstPercent: worstPercent,
            sessionPercent: sessionPercent,
            sessionReset: sessionReset,
            sessionTokens: sessionTokens,
            weeklyPercent: weeklyPercent,
            weeklyReset: weeklyReset,
            byProvider: byProviderStats
        )
    }

    var menuBarText: String? {
        MenuBarMetric.slotsText(
            settings.activeMenuBarSlots,
            metricInputs
        )
    }

    var islandMetricText: String? {
        MenuBarMetric.slotsText(
            [(settings.islandMetric, settings.islandMetricProvider)],
            metricInputs
        )
    }

    // MARK: lifecycle

    func startIfNeeded() {
        guard !started else { return }
        started = true
        sidecar.onEvent = { [weak self] event in self?.handle(event) }
        sidecar.start()
        if settings.notificationsEnabled {
            requestNotifications()
        }

        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refreshRemote()
                let interval = self?.settings.limitsRefreshSeconds ?? 60
                try? await Task.sleep(for: .seconds(interval))
            }
        }
        statusTask = Task { [weak self] in
            while !Task.isCancelled {
                if self?.settings.showStatusDot == true && self?.settings.showLimits == true {
                    await self?.refreshServiceStatus()
                }
                try? await Task.sleep(for: .seconds(300))
            }
        }
        digestTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.maybeSendDigest()
                try? await Task.sleep(for: .seconds(60 * 10))
            }
        }
        refreshSyncTask()

        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.sidecar.requestRefresh()
                if self?.settings.syncEnabled == true {
                    await self?.syncLeaderboardNow()
                } else {
                    await self?.refreshRemote()
                }
            }
        }
    }

    func stop() {
        started = false
        for t in [pollTask, statusTask, digestTask, syncTask] { t?.cancel() }
        pollTask = nil
        statusTask = nil
        digestTask = nil
        syncTask = nil
        syncGeneration += 1
        if activeSyncProcess?.isRunning == true { activeSyncProcess?.terminate() }
        activeSyncProcess = nil
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
        sidecar.stop()
    }

    // MARK: refresh paths

    func refreshNow() {
        sidecar.requestRefresh()
        Task { await refreshRemote() }
    }

    func setClaudeLimitsEnabled(_ enabled: Bool) async {
        settings.claudeLimitsEnabled = enabled
        guard enabled else {
            claudeState = .unavailable(reason: "Claude limits access is off")
            claudeForecastHit = nil
            claudeSamples.removeAll()
            claudeEdge = ConfigurableAlertEdge()
            forecastAlarm = ForecastAlarm()
            return
        }
        if let state = await claude.fetch() {
            acceptClaudeSample(state)
        }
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

    func setLeaderboardSyncEnabled(_ enabled: Bool) {
        settings.syncEnabled = enabled
        leaderboardSyncState = enabled ? .waiting : .off
        refreshSyncTask()
        if enabled {
            Task { await syncLeaderboardNow() }
            Task { await refreshLeaderboard() }
        } else {
            syncGeneration += 1
            sidecar.cancelSyncs()
            if activeSyncProcess?.isRunning == true { activeSyncProcess?.terminate() }
            activeSyncProcess = nil
            wbmState = WbmClient.accountStateForDisabledSync()
        }
    }

    private func refreshSyncTask() {
        syncTask?.cancel()
        syncTask = nil
        guard started, settings.syncEnabled, leaderboardSyncState != .syncing,
              let interval = liveSyncThrottle.nextAttemptDelay() else { return }
        syncTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(max(0.1, interval))) }
            catch { return }
            self?.syncTask = nil
            await self?.maybeSync()
        }
    }

    private func fetchClaudeIfEnabled() async -> ClaudeUsageState? {
        guard settings.claudeLimitsEnabled else { return nil }
        return await claude.fetch()
    }

    /// Opening the dashboard used to start a Keychain read plus two network
    /// requests every time, and their results re-rendered the panel during its
    /// opening animation. The 60 s poll keeps these fresh; opening only
    /// refreshes data that is actually stale, after the panel has settled.
    func refreshRemoteIfStale(maxAge: TimeInterval = 30) {
        guard !remoteRefreshInFlight else { return }
        if let last = lastRemoteRefreshAt, Date().timeIntervalSince(last) < maxAge { return }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            await self?.refreshRemote()
        }
    }

    func refreshRemote() async {
        guard !remoteRefreshInFlight else { return }
        remoteRefreshInFlight = true
        defer {
            remoteRefreshInFlight = false
            lastRemoteRefreshAt = Date()
        }
        async let claudeResult = fetchClaudeIfEnabled()
        // Resolve the whoburnedmore rank FIRST so a slow/prompting Claude
        // Keychain read can never block the leaderboard context from rendering.
        await refreshLeaderboard()
        if let state = await claudeResult {
            acceptClaudeSample(state)
        }
    }

    private func acceptClaudeSample(_ incoming: ClaudeUsageState) {
        guard settings.claudeLimitsEnabled else { return }
        let previousHasData: Bool
        if case .ready = claudeState { previousHasData = true }
        else { previousHasData = false }
        let incomingHasData: Bool
        if case .ready = incoming { incomingHasData = true }
        else { incomingHasData = false }
        guard ProviderSamplePolicy.shouldAccept(
            previousHasData: previousHasData,
            incomingHasData: incomingHasData
        ) else { return }
        claudeState = incoming
        if case .ready = incoming { feedClaudeAlerts() }
    }

    private func refreshLeaderboard() async {
        if signInCleared {
            wbmState = .noAccount
            return
        }
        guard OutboundPrivacyPolicy.allowsLeaderboardNetwork(
            syncEnabled: settings.syncEnabled
        ) else {
            wbmState = WbmClient.accountStateForDisabledSync()
            return
        }
        let newWbm = await wbm.fetch()
        // A user can switch sync off while the request is in flight. Do not
        // publish that response back into the UI after consent was withdrawn.
        // A cleared sign-in must also win over a profile fetched before clearAuth.
        if signInCleared {
            wbmState = .noAccount
            return
        }
        guard settings.syncEnabled else {
            wbmState = WbmClient.accountStateForDisabledSync()
            return
        }
        detectOvertaken(old: wbmState, new: newWbm)
        wbmState = newWbm
        if case .ready = newWbm { recomputeStreak() }
    }

    private func feedClaudeAlerts() {
        let percent = sessionPercent
        if let percent, let last = claudeSamples.last, percent < last.percent {
            claudeSamples.removeAll()
        }
        let now = Date()
        if let percent {
            claudeSamples.append(PercentSample(at: now, percent: percent))
            if claudeSamples.count > 240 { claudeSamples.removeFirst(claudeSamples.count - 240) }
        }
        claudeForecastHit = Forecast.limitHit(samples: claudeSamples, now: now)

        if let hit = claudeForecastHit, let reset = sessionReset, hit >= reset { claudeForecastHit = nil }
        guard settings.notificationsEnabled else { return }
        claudeEdge.thresholds = alertThresholds
        for alert in claudeEdge.feed(percent) {
            let isReset = alert.kind == "reset"
            guard (isReset && settings.notifyReset) || (!isReset && settings.notifyThresholds) else { continue }
            let isCritical = Double(alert.level ?? 0) >= settings.criticalThreshold
            notifier.deliver(provider: "Claude", kind: alert.kind, level: alert.level, percent: alert.percent, isCritical: isCritical)
        }
        if settings.notifyForecast,
           forecastAlarm.feed(forecastHit: claudeForecastHit, percent: percent, now: now),
           let hit = claudeForecastHit {
            notifier.deliverForecast(provider: "Claude", hitAt: hit)
        }
    }

    private var alertThresholds: [Double] {
        Array(Set([settings.warnThreshold, settings.criticalThreshold])).sorted()
    }

    private func feedCodexAlerts(_ limits: CodexLimits) {
        let percent = [limits.primary, limits.secondary].compactMap { $0?.usedPercent }.max()
        codexEdge.thresholds = alertThresholds
        for alert in codexEdge.feed(percent) where settings.notificationsEnabled {
            guard alert.kind == "reset" ? settings.notifyReset : settings.notifyThresholds else { continue }
            notifier.deliver(provider: "Codex", kind: alert.kind, level: alert.level, percent: alert.percent,
                             isCritical: Double(alert.level ?? 0) >= settings.criticalThreshold)
        }
    }

    private func detectOvertaken(old: WbmState, new: WbmState) {
        guard settings.notificationsEnabled, settings.notifyOvertaken,
              case .ready(let previous) = old, case .ready(let current) = new,
              current.wasOvertaken(since: previous), let rank = current.dailyRank else { return }
        notifier.deliverOvertaken(newRank: rank)
    }

    /// Streak = consecutive non-zero days in the UTC 14-day series. Recomputed
    /// whenever burn data lands (below) so it doesn't wait on the whoburnedmore
    /// poll, and again after a rank refresh.
    private func recomputeStreak() {
        guard let days = summary?.days else { return }
        var streak = 0
        for day in days.reversed() {
            if day.tokens > 0 { streak += 1 } else { break }
        }
        streakDays = streak
    }

    func refreshServiceStatus() async {
        anthropicStatus = await Self.fetchStatus("https://status.anthropic.com/api/v2/status.json")
        openaiStatus = await Self.fetchStatus("https://status.openai.com/api/v2/status.json")
    }

    private static func fetchStatus(_ url: String) async -> StatusPageState? {
        guard let u = URL(string: url) else { return nil }
        var req = URLRequest(url: u)
        req.timeoutInterval = 10
        guard let (data, resp) = try? await BoundedHTTP.data(for: req, maxBytes: 256 * 1024),
              resp.statusCode == 200 else { return nil }
        return StatusPageState.decode(from: data)
    }

    private var lastDigestDay: Date?

    private func maybeSendDigest() async {
        guard settings.notificationsEnabled, settings.digestEnabled, let s = summary else { return }
        let now = Date()
        let hour = Calendar.current.component(.hour, from: now)
        let day = Calendar.current.startOfDay(for: now)
        guard hour >= settings.digestHour, lastDigestDay != day else { return }
        lastDigestDay = day
        var rank: Int?
        if case .ready(let p) = wbmState { rank = p.dailyRank }
        notifier.deliverDigest(tokens: s.today.totalTokens, costUSD: s.today.costUSD, dailyRank: rank)
    }

    func syncLeaderboardNow() async {
        let localTokens = summary?.today.totalTokens
        if let localTokens { liveSyncThrottle.observe(tokens: localTokens) }
        _ = liveSyncThrottle.beginIfDue()
        await performLeaderboardSync(markingTokens: localTokens, nativeOnly: false)
        refreshSyncTask()
    }

    private func performLeaderboardSync(markingTokens: Int?, nativeOnly: Bool) async {
        guard settings.syncEnabled else {
            leaderboardSyncState = .off
            return
        }
        guard leaderboardSyncState != .syncing else { return }
        guard let sidecarURL = SidecarClient.sidecarURL() else {
            leaderboardSyncState = .failed("sync helper missing")
            return
        }
        leaderboardSyncState = .syncing
        let generation = syncGeneration

        // Prefer the resident sidecar: it already holds warm parse caches and
        // the native tier the dashboard shows. A cold process reloads every
        // cache and reruns the Codex parser across the whole session archive.
        let result: (ok: Bool, message: String?)
        if let outcome = await sidecar.requestSync(nativeOnly: nativeOnly) {
            result = (outcome.code == 0, outcome.output)
        } else {
            result = await runSyncProcess(sidecarURL, nativeOnly: nativeOnly)
        }
        guard generation == syncGeneration else { return }
        guard started else { return }
        guard settings.syncEnabled else {
            leaderboardSyncState = .off
            return
        }

        if result.ok {
            let now = Date()
            if let markingTokens { liveSyncThrottle.markSynced(tokens: markingTokens) }
            signInCleared = false
            await refreshLeaderboardAfterSync()
            guard settings.syncEnabled, started else { return }
            leaderboardSyncState = .synced(now)
        } else {
            let failure = Self.syncFailure(result.message)
            if failure.signInCleared {
                // The sidecar already dropped the token and handle. Stop showing
                // the previous "Connected as @handle" profile.
                signInCleared = true
                wbmState = .noAccount
            }
            leaderboardSyncState = .failed(failure.message)
            log.error("leaderboard sync failed: \(failure.message)")
        }
    }

    private func runSyncProcess(_ sidecarURL: URL, nativeOnly: Bool) async -> (ok: Bool, message: String?) {
        let p = Process()
        p.executableURL = sidecarURL
        p.arguments = nativeOnly ? ["sync", "--native-only"] : ["sync"]
        var env = ProcessInfo.processInfo.environment
        if let ccusage = SidecarClient.ccusageURL() { env["BURNBAR_CCUSAGE"] = ccusage.path }
        p.environment = env
        p.qualityOfService = .utility
        let output = Pipe()
        p.standardOutput = output
        // stderr carries diagnostics only. Mixing it into stdout would break
        // the exact JSON match on the result below.
        p.standardError = FileHandle.nullDevice

        let result: (ok: Bool, message: String?) = await withCheckedContinuation { continuation in
            p.terminationHandler = { finished in
                let data = output.fileHandleForReading.readDataToEndOfFile()
                let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
                continuation.resume(returning: (finished.terminationStatus == 0, text))
            }
            activeSyncProcess = p
            do {
                try p.run()
            } catch {
                continuation.resume(returning: (false, error.localizedDescription))
            }
        }
        if activeSyncProcess === p { activeSyncProcess = nil }
        return result
    }

    private func maybeSync() async {
        guard settings.syncEnabled, leaderboardSyncState != .syncing,
              let localTokens = summary?.today.totalTokens else { return }
        liveSyncThrottle.observe(tokens: localTokens)
        guard let dueTokens = liveSyncThrottle.beginIfDue() else {
            refreshSyncTask()
            return
        }
        await performLeaderboardSync(markingTokens: dueTokens, nativeOnly: true)
        refreshSyncTask()
    }

    /// A cached board may still be refreshing. Compare snapshot timestamps,
    /// since account usage may include other machines.
    private func refreshLeaderboardAfterSync() async {
        let previous: String?
        if case .ready(let profile) = wbmState { previous = profile.boardGeneratedAt }
        else { previous = nil }
        await refreshLeaderboard()
        guard let previous, case .ready(let profile) = wbmState,
              profile.boardGeneratedAt == previous, profile.dailyRank != nil else { return }
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled, started, settings.syncEnabled else { return }
        await refreshLeaderboard()
    }

    private static func syncFailure(_ output: String?) -> (message: String, signInCleared: Bool) {
        guard let output, !output.isEmpty else { return ("upload failed", false) }
        // `unauthorized` is the sidecar's final failure: refresh already ran,
        // then clearAuth dropped the stored sign-in. `not-connected` means
        // there was nothing to clear. Match the JSON `error` field exactly: a
        // network error message that merely mentions "unauthorized" must not
        // sign the user out.
        struct Failure: Decodable { let error: String? }
        let decode = { (text: Substring) in
            text.data(using: .utf8).flatMap { try? JSONDecoder().decode(Failure.self, from: $0) }?.error
        }
        // The whole output is one JSON object; tolerate a stray leading line
        // by falling back to the last line.
        let code = decode(Substring(output))
            ?? output.split(separator: "\n").last.flatMap { decode($0) }
        switch code {
        case "unauthorized": return ("sign-in expired", true)
        case "not-connected": return ("connect your account", false)
        case "no-usage": return ("no usage found", false)
        case "cancelled": return ("sync is off", false)
        default: return ("upload failed", false)
        }
    }

    // MARK: sidecar events

    private func handle(_ event: SidecarEvent) {
        switch event {
        case .snapshot(let s):
            summary = s
            collectionFailed = false
            liveSyncThrottle.observe(tokens: s.today.totalTokens)
            sessionTokens = sessionMeter.feed(
                todayTokens: s.today.totalTokens,
                windowResetAt: sessionReset
            )
            recomputeStreak()
            lastUpdatedAt = Date()
            if settings.syncEnabled {
                Task { [weak self] in await self?.maybeSync() }
            }
        case .limits(let l):
            if ProviderSamplePolicy.shouldAccept(
                previousHasData: codexLimits?.present == true,
                incomingHasData: l.codex.present
            ), PublishedValuePolicy.shouldPublish(current: codexLimits, incoming: l.codex) {
                codexLimits = l.codex
                feedCodexAlerts(l.codex)
            }
            if let incoming = l.cursor,
               ProviderSamplePolicy.shouldAccept(
                   previousHasData: cursorLimits?.present == true,
                   incomingHasData: incoming.present
               ), PublishedValuePolicy.shouldPublish(current: cursorLimits, incoming: incoming) {
                cursorLimits = incoming
            }
        case .alert(let kind, let provider, let level, let percent):
            // Codex uses the user's thresholds above, never the fixed
            // sidecar defaults in addition to them.
            guard provider != "codex" else { return }
            let isReset = kind == "reset"
            if settings.notificationsEnabled && ((isReset && settings.notifyReset) || (!isReset && settings.notifyThresholds)) {
                let isCritical = Double(level ?? 0) >= settings.criticalThreshold
                notifier.deliver(provider: provider.capitalized, kind: kind, level: level, percent: percent, isCritical: isCritical)
            }
        case .status(let isCollecting, let collectedAt, let error):
            if !isCollecting {
                if collectionFailed != (error != nil) { collectionFailed = error != nil }
                if error == nil, let date = Formatters.parseISO(collectedAt) { lastUpdatedAt = date }
            }
            if PublishedValuePolicy.shouldPublish(current: collecting, incoming: isCollecting) {
                collecting = isCollecting
            }
            if let error { log.warning("sidecar status error: \(error)") }
        case .hello, .heartbeat, .syncResult, .unknown:
            break
        }
    }
}

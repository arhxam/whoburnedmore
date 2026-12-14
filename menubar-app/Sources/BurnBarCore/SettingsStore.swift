import Foundation
import Combine

/// All user preferences, UserDefaults-backed. Every popover section, provider
/// row, notification switch and display mode routes through here so the
/// Settings window is the single source of truth for UI customization.
@MainActor
public final class SettingsStore: ObservableObject {
    private let d: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        d = defaults
        if ProcessInfo.processInfo.environment["BURNBAR_RESET_DEFAULTS"] == "1" {
            for key in Keys.all { defaults.removeObject(forKey: key) }
        }
        let didCompleteOnboarding = Self.bool(d, Keys.onboardingDone, false)
        // Only migrate pre-slot installs. Finishing onboarding without opting
        // in must never turn permissions on at the next launch.
        let legacyPermissions = didCompleteOnboarding && d.object(forKey: Keys.menuBarItemCount) == nil
        textMode = MenuBarTextMode(rawValue: d.string(forKey: Keys.textMode) ?? "") ?? .sessionStatus
        // Metric slots. Explicit values win. A legacy user (only textMode stored)
        // migrates from it. Keep three remembered choices; a fresh install
        // initially displays only overall tokens, with provider limits ready
        // when the user increases the item count.
        let hasLegacy = d.string(forKey: Keys.textMode) != nil
        let migrated = MenuBarMetric.migrate(
            from: MenuBarTextMode(rawValue: d.string(forKey: Keys.textMode) ?? "") ?? .sessionStatus
        )
        let def1: MenuBarMetric = hasLegacy ? migrated.0 : .todayTokens
        let def2: MenuBarMetric = hasLegacy ? migrated.1 : .sessionPercent
        let def3: MenuBarMetric = hasLegacy ? .none : .sessionPercent
        let rawMetric1 = MenuBarMetric(rawValue: d.string(forKey: Keys.metricSlot1) ?? "") ?? def1
        let rawMetric2 = MenuBarMetric(rawValue: d.string(forKey: Keys.metricSlot2) ?? "") ?? def2
        let rawMetric3 = MenuBarMetric(rawValue: d.string(forKey: Keys.metricSlot3) ?? "") ?? def3
        func explicitSource(_ stored: String?, metric: MenuBarMetric, fallback: String) -> String {
            let source = stored ?? fallback
            // In v0.6 "all" session/weekly fields were actually Claude fields.
            // Preserve the value while making that ownership visible.
            if source == "all", [.sessionPercent, .sessionCountdown, .sessionTokens, .weeklyPercent, .weeklyReset].contains(metric) {
                return "claude"
            }
            return source
        }
        let source1 = explicitSource(d.string(forKey: Keys.metricProvider1), metric: rawMetric1, fallback: "all")
        let source2 = explicitSource(d.string(forKey: Keys.metricProvider2), metric: rawMetric2, fallback: hasLegacy ? "all" : "claude")
        let source3 = explicitSource(d.string(forKey: Keys.metricProvider3), metric: rawMetric3, fallback: hasLegacy ? "all" : "codex")
        metricProvider1 = source1
        metricProvider2 = source2
        metricProvider3 = source3
        metricSlot1 = MenuBarMetric.normalized(rawMetric1, for: source1, allowNone: true)
        metricSlot2 = MenuBarMetric.normalized(rawMetric2, for: source2, allowNone: true)
        metricSlot3 = MenuBarMetric.normalized(rawMetric3, for: source3, allowNone: true)
        if d.object(forKey: Keys.menuBarItemCount) != nil {
            menuBarItemCount = min(3, max(0, d.integer(forKey: Keys.menuBarItemCount)))
        } else {
            // Migrate hidden legacy slots without changing the visible order.
            // A fresh install starts compact; existing installations retain
            // their exact visible choices, including an icon-only bar.
            let slots = [(MenuBarMetric.normalized(rawMetric1, for: source1, allowNone: true), source1),
                         (MenuBarMetric.normalized(rawMetric2, for: source2, allowNone: true), source2),
                         (MenuBarMetric.normalized(rawMetric3, for: source3, allowNone: true), source3)]
            let visible = slots.filter { $0.0 != .none }
            let existing = hasLegacy || didCompleteOnboarding ||
                [Keys.metricSlot1, Keys.metricSlot2, Keys.metricSlot3].contains { defaults.object(forKey: $0) != nil }
            let initialCount = existing ? visible.count : 1
            menuBarItemCount = initialCount
            let ordered = visible + slots.filter { $0.0 == .none }
            metricSlot1 = ordered[0].0
            metricProvider1 = ordered[0].1
            metricSlot2 = ordered[1].0
            metricProvider2 = ordered[1].1
            metricSlot3 = ordered[2].0
            metricProvider3 = ordered[2].1
            // Property observers do not run during initialization.
            for (index, key) in [Keys.metricSlot1, Keys.metricSlot2, Keys.metricSlot3].enumerated() {
                d.set(ordered[index].0.rawValue, forKey: key)
            }
            for (index, key) in [Keys.metricProvider1, Keys.metricProvider2, Keys.metricProvider3].enumerated() {
                d.set(ordered[index].1, forKey: key)
            }
            d.set(initialCount, forKey: Keys.menuBarItemCount)
        }
        let islandSource = d.string(forKey: Keys.islandMetricProvider) ?? "all"
        islandMetricProvider = islandSource
        let rawIslandMetric = MenuBarMetric(rawValue: d.string(forKey: Keys.islandMetric) ?? "") ?? .tightestLimit
        islandMetric = MenuBarMetric.normalized(rawIslandMetric, for: islandSource, allowNone: true)
        tintThresholds = Self.bool(d, Keys.tintThresholds, true)
        showLimits = Self.bool(d, Keys.showLimits, true)
        showForecast = Self.bool(d, Keys.showForecast, true)
        showPerModel = Self.bool(d, Keys.showPerModel, true)
        showBurn = Self.bool(d, Keys.showBurn, true)
        showStreak = Self.bool(d, Keys.showStreak, true)
        showTools = Self.bool(d, Keys.showTools, true)
        showSessions = Self.bool(d, Keys.showSessions, true)
        showWbm = Self.bool(d, Keys.showWbm, true)
        showRival = Self.bool(d, Keys.showRival, true)
        showStatusDot = Self.bool(d, Keys.showStatusDot, true)
        // Default: only Claude + Codex are shown; the rest are opt-in so the
        // panel starts focused instead of a wall of empty rings.
        providerClaude = Self.bool(d, Keys.providerClaude, true)
        providerCodex = Self.bool(d, Keys.providerCodex, true)
        providerCursor = Self.bool(d, Keys.providerCursor, false)
        providerVscode = Self.bool(d, Keys.providerVscode, false)
        providerLongtail = Self.bool(d, Keys.providerLongtail, false)
        providerCopilot = Self.bool(d, Keys.providerCopilot, false)
        providerGemini = Self.bool(d, Keys.providerGemini, false)
        // Default: NO hero — just the clean rings row. The big summary ring is
        // opt-in (Settings → Popover → Primary).
        let primary = d.string(forKey: Keys.primaryProvider) ?? "none"
        primaryProvider = ["provider:gemini", "provider:copilot"].contains(primary) ? "none" : primary
        warnThreshold = Self.normalizedWarnThreshold(Self.double(d, Keys.warnThreshold, 80))
        criticalThreshold = Self.normalizedCriticalThreshold(Self.double(d, Keys.criticalThreshold, 95))
        notifyThresholds = Self.bool(d, Keys.notifyThresholds, true)
        notifyReset = Self.bool(d, Keys.notifyReset, true)
        notifyForecast = Self.bool(d, Keys.notifyForecast, true)
        notifyOvertaken = Self.bool(d, Keys.notifyOvertaken, false)
        digestEnabled = Self.bool(d, Keys.digestEnabled, false)
        digestHour = Self.normalizedDigestHour(Self.double(d, Keys.digestHour, 21))
        limitsRefreshSeconds = Self.normalizedRefreshSeconds(Self.double(d, Keys.limitsRefresh, 60))
        syncEnabled = Self.bool(d, Keys.syncEnabled, false)
        // Fresh installs must opt in. Completed v0.6 users retain the behavior
        // they already had so an update does not silently disable their limits.
        claudeLimitsEnabled = Self.bool(d, Keys.claudeLimitsEnabled, legacyPermissions)
        notificationsEnabled = Self.bool(d, Keys.notificationsEnabled, legacyPermissions)
        onboardingDone = didCompleteOnboarding
        startupSetupReviewed = Self.bool(d, Keys.startupSetupReviewed, false)
        if legacyPermissions {
            d.set(claudeLimitsEnabled, forKey: Keys.claudeLimitsEnabled)
            d.set(notificationsEnabled, forKey: Keys.notificationsEnabled)
        }
    }

    // MARK: published + persisted

    @Published public var textMode: MenuBarTextMode { didSet { d.set(textMode.rawValue, forKey: Keys.textMode) } }
    @Published public var metricSlot1: MenuBarMetric { didSet { d.set(metricSlot1.rawValue, forKey: Keys.metricSlot1) } }
    @Published public var metricSlot2: MenuBarMetric { didSet { d.set(metricSlot2.rawValue, forKey: Keys.metricSlot2) } }
    @Published public var metricSlot3: MenuBarMetric { didSet { d.set(metricSlot3.rawValue, forKey: Keys.metricSlot3) } }
    @Published public private(set) var menuBarItemCount: Int
    @Published public var metricProvider1: String { didSet { d.set(metricProvider1, forKey: Keys.metricProvider1) } }
    @Published public var metricProvider2: String { didSet { d.set(metricProvider2, forKey: Keys.metricProvider2) } }
    @Published public var metricProvider3: String { didSet { d.set(metricProvider3, forKey: Keys.metricProvider3) } }
    @Published public var tintThresholds: Bool { didSet { d.set(tintThresholds, forKey: Keys.tintThresholds) } }
    @Published public var islandMetric: MenuBarMetric { didSet { d.set(islandMetric.rawValue, forKey: Keys.islandMetric) } }
    @Published public var islandMetricProvider: String { didSet { d.set(islandMetricProvider, forKey: Keys.islandMetricProvider) } }

    @Published public var showLimits: Bool { didSet { d.set(showLimits, forKey: Keys.showLimits) } }
    @Published public var showForecast: Bool { didSet { d.set(showForecast, forKey: Keys.showForecast) } }
    @Published public var showPerModel: Bool { didSet { d.set(showPerModel, forKey: Keys.showPerModel) } }
    @Published public var showBurn: Bool { didSet { d.set(showBurn, forKey: Keys.showBurn) } }
    @Published public var showStreak: Bool { didSet { d.set(showStreak, forKey: Keys.showStreak) } }
    @Published public var showTools: Bool { didSet { d.set(showTools, forKey: Keys.showTools) } }
    @Published public var showSessions: Bool { didSet { d.set(showSessions, forKey: Keys.showSessions) } }
    @Published public var showWbm: Bool { didSet { d.set(showWbm, forKey: Keys.showWbm) } }
    @Published public var showRival: Bool { didSet { d.set(showRival, forKey: Keys.showRival) } }
    @Published public var showStatusDot: Bool { didSet { d.set(showStatusDot, forKey: Keys.showStatusDot) } }

    @Published public var providerClaude: Bool { didSet { d.set(providerClaude, forKey: Keys.providerClaude) } }
    @Published public var providerCodex: Bool { didSet { d.set(providerCodex, forKey: Keys.providerCodex) } }
    @Published public var providerCursor: Bool { didSet { d.set(providerCursor, forKey: Keys.providerCursor) } }
    @Published public var providerVscode: Bool { didSet { d.set(providerVscode, forKey: Keys.providerVscode) } }
    @Published public var providerLongtail: Bool { didSet { d.set(providerLongtail, forKey: Keys.providerLongtail) } }
    @Published public var providerCopilot: Bool { didSet { d.set(providerCopilot, forKey: Keys.providerCopilot) } }
    @Published public var providerGemini: Bool { didSet { d.set(providerGemini, forKey: Keys.providerGemini) } }
    /// Popover hero: "none" | "tightest" | "provider:<id>".
    @Published public var primaryProvider: String { didSet { d.set(primaryProvider, forKey: Keys.primaryProvider) } }

    @Published public var warnThreshold: Double { didSet { d.set(warnThreshold, forKey: Keys.warnThreshold) } }
    @Published public var criticalThreshold: Double { didSet { d.set(criticalThreshold, forKey: Keys.criticalThreshold) } }
    @Published public var notifyThresholds: Bool { didSet { d.set(notifyThresholds, forKey: Keys.notifyThresholds) } }
    @Published public var notifyReset: Bool { didSet { d.set(notifyReset, forKey: Keys.notifyReset) } }
    @Published public var notifyForecast: Bool { didSet { d.set(notifyForecast, forKey: Keys.notifyForecast) } }
    @Published public var notifyOvertaken: Bool { didSet { d.set(notifyOvertaken, forKey: Keys.notifyOvertaken) } }
    @Published public var digestEnabled: Bool { didSet { d.set(digestEnabled, forKey: Keys.digestEnabled) } }
    @Published public var digestHour: Int { didSet { d.set(Double(digestHour), forKey: Keys.digestHour) } }

    @Published public var limitsRefreshSeconds: Int { didSet { d.set(Double(limitsRefreshSeconds), forKey: Keys.limitsRefresh) } }
    @Published public var syncEnabled: Bool { didSet { d.set(syncEnabled, forKey: Keys.syncEnabled) } }
    @Published public var claudeLimitsEnabled: Bool { didSet { d.set(claudeLimitsEnabled, forKey: Keys.claudeLimitsEnabled) } }
    @Published public var notificationsEnabled: Bool { didSet { d.set(notificationsEnabled, forKey: Keys.notificationsEnabled) } }
    @Published public var startupSetupReviewed: Bool { didSet { d.set(startupSetupReviewed, forKey: Keys.startupSetupReviewed) } }
    @Published public var onboardingDone: Bool { didSet { d.set(onboardingDone, forKey: Keys.onboardingDone) } }

    /// Only active items participate in rendering; hidden choices are retained.
    public var activeMenuBarSlots: [(MenuBarMetric, String)] {
        Array([(metricSlot1, metricProvider1), (metricSlot2, metricProvider2),
               (metricSlot3, metricProvider3)].prefix(menuBarItemCount))
    }

    public func setMenuBarItemCount(_ count: Int) {
        let count = min(3, max(0, count))
        // Fill only newly enabled legacy empty slots. Hidden choices survive
        // reducing the count and are restored when the user adds an item.
        if count >= 1 { metricSlot1 = MenuBarMetric.normalized(metricSlot1, for: metricProvider1, allowNone: false) }
        if count >= 2 { metricSlot2 = MenuBarMetric.normalized(metricSlot2, for: metricProvider2, allowNone: false) }
        if count >= 3 { metricSlot3 = MenuBarMetric.normalized(metricSlot3, for: metricProvider3, allowNone: false) }
        menuBarItemCount = count
        d.set(count, forKey: Keys.menuBarItemCount)
    }

    /// Display filter: is this tool's UI row enabled?
    public func providerEnabled(_ tool: String) -> Bool {
        switch tool.lowercased() {
        case "claude": return providerClaude
        case "codex": return providerCodex
        // Grok Bot comes from the same Cursor sign-in and usage events.
        case "cursor", "grokbot": return providerCursor
        case "copilot", "github copilot", "copilot-chat": return providerCopilot
        case "gemini", "gemini-cli": return providerGemini
        case "cline", "roo", "continue": return providerVscode
        default: return providerLongtail
        }
    }

    public enum Keys {
        public static let textMode = "menubar.textMode"
        public static let metricSlot1 = "menubar.metricSlot1"
        public static let metricSlot2 = "menubar.metricSlot2"
        public static let metricSlot3 = "menubar.metricSlot3"
        public static let menuBarItemCount = "menubar.itemCount"
        public static let metricProvider1 = "menubar.metricProvider1"
        public static let metricProvider2 = "menubar.metricProvider2"
        public static let metricProvider3 = "menubar.metricProvider3"
        public static let tintThresholds = "menubar.tint"
        public static let islandMetric = "island.metric"
        public static let islandMetricProvider = "island.metricProvider"
        public static let showLimits = "popover.showLimits"
        public static let showForecast = "popover.showForecast"
        public static let showPerModel = "popover.showPerModel"
        public static let showBurn = "popover.showBurn"
        public static let showStreak = "popover.showStreak"
        public static let showTools = "popover.showTools"
        public static let showSessions = "popover.showSessions"
        public static let showWbm = "popover.showWbm"
        public static let showRival = "popover.showRival"
        public static let showStatusDot = "popover.showStatusDot"
        public static let providerClaude = "provider.claude"
        public static let providerCodex = "provider.codex"
        public static let providerCursor = "provider.cursor"
        public static let providerVscode = "provider.vscode"
        public static let providerLongtail = "provider.longtail"
        public static let providerCopilot = "provider.copilot"
        public static let providerGemini = "provider.gemini"
        public static let primaryProvider = "popover.primaryProvider"
        public static let warnThreshold = "notify.warnThreshold"
        public static let criticalThreshold = "notify.criticalThreshold"
        public static let notifyThresholds = "notify.thresholds"
        public static let notifyReset = "notify.reset"
        public static let notifyForecast = "notify.forecast"
        public static let notifyOvertaken = "notify.overtaken"
        public static let digestEnabled = "notify.digest"
        public static let digestHour = "notify.digestHour"
        public static let limitsRefresh = "refresh.limitsSeconds"
        public static let syncEnabled = "sync.enabled"
        public static let claudeLimitsEnabled = "permissions.claudeLimits"
        public static let notificationsEnabled = "permissions.notifications"
        public static let startupSetupReviewed = "setup.startupReviewed"
        public static let onboardingDone = "onboarding.done"
        public static let all: [String] = [
            textMode, metricSlot1, metricSlot2, metricSlot3, menuBarItemCount,
            metricProvider1, metricProvider2, metricProvider3, tintThresholds, islandMetric, islandMetricProvider,
            showLimits, showForecast, showPerModel, showBurn,
            showStreak, showTools, showSessions, showWbm, showRival, showStatusDot,
            providerClaude, providerCodex, providerCursor, providerVscode, providerLongtail, providerCopilot, providerGemini, primaryProvider,
            warnThreshold, criticalThreshold, notifyThresholds, notifyReset, notifyForecast,
            notifyOvertaken, digestEnabled, digestHour, limitsRefresh, syncEnabled,
            claudeLimitsEnabled, notificationsEnabled, onboardingDone, startupSetupReviewed,
        ]
    }

    private static func bool(_ d: UserDefaults, _ key: String, _ def: Bool) -> Bool {
        d.object(forKey: key) == nil ? def : d.bool(forKey: key)
    }
    private static func double(_ d: UserDefaults, _ key: String, _ def: Double) -> Double {
        d.object(forKey: key) == nil ? def : d.double(forKey: key)
    }

    private static func nearest(_ value: Double, supported: [Double], fallback: Double) -> Double {
        guard value.isFinite else { return fallback }
        return supported.min {
            let left = abs($0 - value)
            let right = abs($1 - value)
            return left == right ? $0 < $1 : left < right
        } ?? fallback
    }

    static func normalizedRefreshSeconds(_ value: Double) -> Int {
        guard value > 0 else { return 60 }
        return Int(nearest(value, supported: [60, 120, 300], fallback: 60))
    }

    static func normalizedWarnThreshold(_ value: Double) -> Double {
        nearest(value, supported: [60, 70, 75, 80, 85], fallback: 80)
    }

    static func normalizedCriticalThreshold(_ value: Double) -> Double {
        nearest(value, supported: [85, 90, 95, 98], fallback: 95)
    }

    static func normalizedDigestHour(_ value: Double) -> Int {
        Int(nearest(value, supported: [18, 19, 20, 21, 22], fallback: 21))
    }
}

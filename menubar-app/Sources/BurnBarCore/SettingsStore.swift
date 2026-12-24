import Combine
import Foundation

/// The one value shown next to the flame in the menu bar.
public enum MenuBarValue: String, CaseIterable, Sendable {
    case tokens, cost, limit, tokensAndLimit, icon

    public var label: String {
        switch self {
        case .tokens: return "Tokens today"
        case .cost: return "Cost today"
        case .limit: return "Highest limit used"
        case .tokensAndLimit: return "Tokens and limit"
        case .icon: return "Icon only"
        }
    }

    /// nil until there is something to show. Never blank once usage is known:
    /// without a limit to show, the token count stands in.
    public func text(today: TotalsLine?, highestLimit: Double?) -> String? {
        let tokens = today.map { Formatters.compactTokens($0.totalTokens) }
        let limit = Formatters.percent(highestLimit)
        switch self {
        case .tokens: return tokens
        case .cost: return today.map { Formatters.usd($0.costUSD) }
        case .limit: return limit ?? tokens
        case .tokensAndLimit:
            let parts = [tokens, limit].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        case .icon: return nil
        }
    }
}

/// Every user preference, backed by UserDefaults.
@MainActor
public final class SettingsStore: ObservableObject {
    private let d: UserDefaults

    @Published public var menuBarValue: MenuBarValue { didSet { d.set(menuBarValue.rawValue, forKey: Keys.menuBarValue) } }
    @Published public var syncEnabled: Bool { didSet { d.set(syncEnabled, forKey: Keys.syncEnabled) } }
    @Published public var claudeLimitsEnabled: Bool { didSet { d.set(claudeLimitsEnabled, forKey: Keys.claudeLimitsEnabled) } }
    @Published public var notificationsEnabled: Bool { didSet { d.set(notificationsEnabled, forKey: Keys.notificationsEnabled) } }
    @Published public var setupDone: Bool { didSet { d.set(setupDone, forKey: Keys.setupDone) } }

    public init(defaults: UserDefaults = .standard) {
        d = defaults
        let didSetup = defaults.bool(forKey: Keys.setupDone)
        setupDone = didSetup
        syncEnabled = defaults.bool(forKey: Keys.syncEnabled)
        // Someone who finished setup before v0.7 used both features without an
        // explicit choice being stored. Keep them on. Everyone else opts in.
        let before07 = didSetup && defaults.object(forKey: Keys.menuBarValue) == nil
            && defaults.object(forKey: Keys.oldItemCount) == nil
        func permission(_ key: String) -> Bool {
            defaults.object(forKey: key) == nil ? before07 : defaults.bool(forKey: key)
        }
        claudeLimitsEnabled = permission(Keys.claudeLimitsEnabled)
        // v0.8 could turn limit alerts off and keep other notifications on. Limit
        // alerts are the only ones left, so that choice decides during the update.
        let declinedAlerts = defaults.object(forKey: Keys.menuBarValue) == nil
            && defaults.object(forKey: Keys.oldLimitAlerts) as? Bool == false
        notificationsEnabled = permission(Keys.notificationsEnabled) && !declinedAlerts
        menuBarValue = defaults.string(forKey: Keys.menuBarValue).flatMap(MenuBarValue.init)
            ?? Self.migratedValue(defaults)
        // Property observers do not run during initialization.
        d.set(menuBarValue.rawValue, forKey: Keys.menuBarValue)
        d.set(claudeLimitsEnabled, forKey: Keys.claudeLimitsEnabled)
        d.set(notificationsEnabled, forKey: Keys.notificationsEnabled)
    }

    /// The closest single value to the up-to-three slots of v0.7 and v0.8, or to
    /// the text mode before them. The old keys stay, so going back keeps them.
    private static func migratedValue(_ d: UserDefaults) -> MenuBarValue {
        guard let count = d.object(forKey: Keys.oldItemCount) as? Int else {
            switch d.string(forKey: "menubar.textMode") {
            case "todayCost": return .cost
            case "sessionStatus", "limitPercent": return .limit
            case "tokensPlusLimit": return .tokensAndLimit
            case "iconOnly": return .icon
            default: return .tokens
            }
        }
        let shown = (1...3).prefix(max(0, count)).compactMap { d.string(forKey: "menubar.metricSlot\($0)") }
            .filter { $0 != "none" }
        if count == 0 { return .icon }
        let limits: Set = ["sessionPercent", "sessionCountdown", "weeklyPercent", "weeklyReset", "tightestLimit", "creditsRemaining"]
        let showsLimit = shown.contains(where: limits.contains)
        if shown.contains(where: { ["todayTokens", "weekTokens", "sessionTokens"].contains($0) }) {
            return showsLimit ? .tokensAndLimit : .tokens
        }
        if shown.contains(where: { ["todayCost", "weekCost"].contains($0) }) { return .cost }
        return showsLimit ? .limit : .tokens
    }

    public enum Keys {
        public static let menuBarValue = "menubar.value"
        public static let syncEnabled = "sync.enabled"
        public static let claudeLimitsEnabled = "permissions.claudeLimits"
        public static let notificationsEnabled = "permissions.notifications"
        public static let setupDone = "onboarding.done"
        static let oldItemCount = "menubar.itemCount"
        static let oldLimitAlerts = "notify.thresholds"
    }
}

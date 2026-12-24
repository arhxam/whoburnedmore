import Foundation

/// One usage window of one tool. `percent` always means "used".
public struct UsageLimit: Equatable, Identifiable, Sendable {
    /// The tool id, which also picks its icon.
    public let tool: String
    public let name: String
    public let percent: Double
    public let reset: Date?
    public var id: String { "\(tool).\(name)" }

    public init(tool: String, name: String, percent: Double, reset: Date?) {
        self.tool = tool
        self.name = name
        self.percent = percent
        self.reset = reset
    }

    /// nil when the tool didn't report a percentage. A window whose reset time
    /// has passed is empty again, even if the last report predates the reset.
    init?(tool: String, name: String, percent: Double?, resetsAt: String?, now: Date) {
        guard let percent, percent.isFinite else { return nil }
        let reset = Formatters.parseISO(resetsAt)
        let passed = reset.map { $0 <= now } ?? false
        self.init(tool: tool, name: name, percent: passed ? 0 : percent, reset: passed ? nil : reset)
    }

    /// Every window the tools report, in a fixed order.
    public static func all(
        claude: ClaudeUsage?, codex: CodexLimits?, cursor: CursorLimits?, now: Date = Date()
    ) -> [UsageLimit] {
        var limits: [UsageLimit?] = []
        if let claude {
            limits.append(.init(tool: "claude", name: "Claude 5-hour", percent: claude.fiveHour?.utilization,
                                resetsAt: claude.fiveHour?.resetsAt, now: now))
            limits.append(.init(tool: "claude", name: "Claude weekly", percent: claude.sevenDay?.utilization,
                                resetsAt: claude.sevenDay?.resetsAt, now: now))
            for scoped in claude.scoped where scoped.kind == "weekly_scoped" {
                guard let model = scoped.modelName else { continue }
                limits.append(.init(tool: "claude", name: "\(model) weekly", percent: scoped.percent,
                                    resetsAt: scoped.resetsAt, now: now))
            }
        }
        if let codex, codex.present {
            limits.append(.init(tool: "codex", name: "Codex 5-hour", percent: codex.primary?.usedPercent,
                                resetsAt: codex.primary?.resetsAt, now: now))
            limits.append(.init(tool: "codex", name: "Codex weekly", percent: codex.secondary?.usedPercent,
                                resetsAt: codex.secondary?.resetsAt, now: now))
        }
        if let cursor, cursor.present {
            limits.append(.init(tool: "cursor", name: "Cursor plan", percent: cursor.planPercent,
                                resetsAt: cursor.renewsAt, now: now))
        }
        return limits.compactMap { $0 }
    }
}

/// How close to a limit: colours the menu bar and the bars.
public enum LimitLevel: Equatable, Sendable {
    case normal, high, critical

    public init(percent: Double?) {
        switch percent {
        case .some(let p) where p >= 95: self = .critical
        case .some(let p) where p >= 80: self = .high
        default: self = .normal
        }
    }
}

/// Decides when a limit is worth a notification: once when it reaches 80%, once
/// at 95%, and once when a limit that was high has reset.
public struct LimitAlerts: Sendable {
    public enum Kind: Equatable, Sendable { case reached(Int), reset }
    public struct Alert: Equatable, Sendable {
        public let limit: UsageLimit
        public let kind: Kind
    }

    private var previous: [String: Double] = [:]

    public init() {}

    public mutating func feed(_ limits: [UsageLimit]) -> [Alert] {
        limits.compactMap { limit in
            defer { previous[limit.id] = limit.percent }
            // Nothing to compare the first reading with: don't alert at launch.
            guard let before = previous[limit.id] else { return nil }
            if before >= 80, limit.percent < 80 { return Alert(limit: limit, kind: .reset) }
            guard let level = [95, 80].first(where: { before < Double($0) && limit.percent >= Double($0) }) else { return nil }
            return Alert(limit: limit, kind: .reached(level))
        }
    }
}

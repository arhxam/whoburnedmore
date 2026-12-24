import Foundation

// MARK: - Sidecar protocol models (mirror of sidecar/src/protocol.ts)

public struct DayPoint: Codable, Equatable, Sendable {
    public let date: String
    public let tokens: Int
    public let costUSD: Double
}

public struct ToolBreakdown: Codable, Equatable, Sendable, Identifiable {
    public let tool: String
    public let tokens: Int
    public let costUSD: Double
    public var id: String { tool }
}

public struct TotalsLine: Codable, Equatable, Sendable {
    public let totalTokens: Int
    public let costUSD: Double
}

public struct Summary: Codable, Equatable, Sendable {
    public let generatedAt: String
    public let today: TotalsLine
    /// The last 14 UTC days, oldest first.
    public let days: [DayPoint]
    public let byToolToday: [ToolBreakdown]
    public let partial: Bool
}

public struct WindowLimit: Codable, Equatable, Sendable {
    public let label: String
    public let usedPercent: Double?
    public let windowMinutes: Double?
    public let resetsAt: String?
}

public struct CodexLimits: Codable, Equatable, Sendable {
    public let present: Bool
    public let primary: WindowLimit?
    public let secondary: WindowLimit?
}

public struct CursorLimits: Codable, Equatable, Sendable {
    public let present: Bool
    public let planPercent: Double?
    public let renewsAt: String?
}

public struct Limits: Codable, Equatable, Sendable {
    public let codex: CodexLimits
    public let cursor: CursorLimits?
}

/// One NDJSON line from the sidecar. Unknown types decode to `.unknown`.
public enum SidecarEvent: Equatable, Sendable {
    case snapshot(Summary)
    case limits(Limits)
    case status(collecting: Bool, lastFullCollectAt: String?, error: String?)
    /// Reply to a `sync` request.
    case syncResult(id: String, code: Int, output: String)
    case unknown

    public static func parse(line: String) -> SidecarEvent? {
        guard let data = line.trimmingCharacters(in: .whitespaces).data(using: .utf8),
              !data.isEmpty else { return nil }
        struct Probe: Decodable {
            let type: String
            let summary: Summary?
            let limits: Limits?
            let collecting: Bool?
            let lastFullCollectAt: String?
            let error: String?
            let id: String?
            let code: Int?
            let output: String?
        }
        guard let p = try? JSONDecoder().decode(Probe.self, from: data) else { return nil }
        switch p.type {
        case "snapshot": return p.summary.map { .snapshot($0) }
        case "limits": return p.limits.map { .limits($0) }
        case "status": return .status(collecting: p.collecting ?? false, lastFullCollectAt: p.lastFullCollectAt, error: p.error)
        case "syncResult":
            guard let id = p.id, let code = p.code else { return .unknown }
            return .syncResult(id: id, code: code, output: p.output ?? "")
        default: return .unknown
        }
    }
}

// MARK: - Claude usage models (Anthropic OAuth usage endpoint)

public struct ClaudeWindow: Equatable, Sendable {
    public let utilization: Double?
    public let resetsAt: String?

    public init(utilization: Double?, resetsAt: String?) {
        self.utilization = utilization
        self.resetsAt = resetsAt
    }
}

public struct ClaudeScopedLimit: Equatable, Sendable {
    public let kind: String?
    public let percent: Double?
    public let resetsAt: String?
    public let modelName: String?

    public init(kind: String?, percent: Double?, resetsAt: String?, modelName: String?) {
        self.kind = kind
        self.percent = percent
        self.resetsAt = resetsAt
        self.modelName = modelName
    }
}

public struct ClaudeUsage: Equatable, Sendable {
    public let fiveHour: ClaudeWindow?
    public let sevenDay: ClaudeWindow?
    public let scoped: [ClaudeScopedLimit]

    public init(fiveHour: ClaudeWindow?, sevenDay: ClaudeWindow?, scoped: [ClaudeScopedLimit]) {
        self.fiveHour = fiveHour
        self.sevenDay = sevenDay
        self.scoped = scoped
    }

    /// Decode the raw endpoint JSON (tolerant: unknown fields ignored, nulls fine).
    public static func decode(from data: Data) -> ClaudeUsage? {
        struct Raw: Decodable {
            struct Win: Decodable {
                let utilization: Double?
                let resets_at: String?
            }
            struct Lim: Decodable {
                struct Scope: Decodable {
                    struct M: Decodable { let display_name: String? }
                    let model: M?
                }
                let kind: String?
                let percent: Double?
                let resets_at: String?
                let scope: Scope?
            }
            let five_hour: Win?
            let seven_day: Win?
            let limits: [Lim]?
        }
        guard let raw = try? JSONDecoder().decode(Raw.self, from: data) else { return nil }
        let scoped = (raw.limits ?? []).map {
            ClaudeScopedLimit(
                kind: $0.kind,
                percent: $0.percent,
                resetsAt: $0.resets_at,
                modelName: $0.scope?.model?.display_name
            )
        }
        return ClaudeUsage(
            fiveHour: raw.five_hour.map { ClaudeWindow(utilization: $0.utilization, resetsAt: $0.resets_at) },
            sevenDay: raw.seven_day.map { ClaudeWindow(utilization: $0.utilization, resetsAt: $0.resets_at) },
            scoped: scoped
        )
    }
}

// MARK: - whoburnedmore models

public struct LeaderboardRow: Decodable, Equatable, Identifiable, Sendable {
    public let rank: Int
    public let handle: String
    public let todayTokens: Int
    public var id: String { handle.lowercased() }

    public init(rank: Int, handle: String, todayTokens: Int) {
        self.rank = rank
        self.handle = handle
        self.todayTokens = todayTokens
    }
}

/// Today's public leaderboard.
public struct Leaderboard: Decodable, Equatable, Sendable {
    public let generatedAt: String?
    public let rows: [LeaderboardRow]

    public init(rows: [LeaderboardRow], generatedAt: String? = nil) {
        self.generatedAt = generatedAt
        self.rows = rows
    }

    public static func decode(data: Data) -> Leaderboard? {
        try? JSONDecoder().decode(Leaderboard.self, from: data)
    }

    /// Five rows: today's top two plus the person's neighbours, or the top five
    /// when the person isn't on today's board.
    public func context(for handle: String, maxRows: Int = 5) -> [LeaderboardRow] {
        var seen = Set<String>()
        let ranked = rows
            .sorted { ($0.rank, $0.handle) < ($1.rank, $1.handle) }
            .filter { seen.insert($0.id).inserted }
        guard let me = ranked.firstIndex(where: { $0.id == handle.lowercased() }) else {
            return Array(ranked.prefix(maxRows))
        }
        let nearest = ranked.indices.sorted { (abs($0 - me), $0) < (abs($1 - me), $1) }
        var picked: [Int] = []
        for index in Array(ranked.indices.prefix(2)) + nearest where picked.count < maxRows && !picked.contains(index) {
            picked.append(index)
        }
        return picked.sorted().map { ranked[$0] }
    }
}

/// Where the signed-in person stands today.
public struct Standing: Equatable, Sendable {
    public let handle: String
    /// nil when they have no usage on today's board.
    public let rank: Int?
    public let rows: [LeaderboardRow]
    public let generatedAt: String?

    /// nil when the profile response can't be read. The board is optional: the
    /// rank is still useful without it.
    public init?(handle: String, profile: Data, board: Leaderboard?) {
        struct Profile: Decodable { let dailyRank: Int? }
        guard let decoded = try? JSONDecoder().decode(Profile.self, from: profile) else { return nil }
        self.handle = handle
        rank = decoded.dailyRank
        rows = board?.context(for: handle) ?? []
        generatedAt = board?.generatedAt
    }
}

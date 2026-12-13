import Foundation

public enum CollectionState: Equatable {
    case starting, refreshing, partial, live, unavailable

    public init(hasSnapshot: Bool, partial: Bool, collecting: Bool, failed: Bool) {
        if failed { self = .unavailable }
        else if !hasSnapshot { self = .starting }
        else if collecting { self = .refreshing }
        else if partial { self = .partial }
        else { self = .live }
    }
}

extension ProviderLimit {
    /// Surface the same window that drives the menu-bar warning, including
    /// weekly and model-specific limits. Preserve source order on ties.
    public var busiestWindow: ProviderMetric? {
        metrics.filter { $0.percent != nil }.max { ($0.percent ?? 0) < ($1.percent ?? 0) }
    }
}

extension ProviderMetric {
    public func capBeforeReset(at now: Date) -> Date? {
        guard let forecast, forecast > now, let reset, forecast < reset,
              let percent, percent > 0, percent < 100 else { return nil }
        return forecast
    }
}

extension WbmProfile {
    public var nextRankGap: (handle: String, tokens: Int)? {
        guard let me = leaderboardContext.first(where: { $0.id == handle.lowercased() }),
              me.rank > 1, me.todayTokens >= 0,
              let next = leaderboardContext.first(where: { $0.rank == me.rank - 1 }),
              next.todayTokens > me.todayTokens else { return nil }
        return (next.handle, next.todayTokens - me.todayTokens)
    }
}

import XCTest
@testable import BurnBarCore

final class DashboardTests: XCTestCase {
    @MainActor func testUnselectedPermissionsStayOffAfterOnboarding() {
        let defaults = UserDefaults(suiteName: "dashboard-\(UUID().uuidString)")!
        let first = SettingsStore(defaults: defaults)
        first.onboardingDone = true
        let next = SettingsStore(defaults: defaults)
        XCTAssertFalse(next.claudeLimitsEnabled)
        XCTAssertFalse(next.notificationsEnabled)
    }

    func testStatusRequiresSuccessfulLocalSnapshot() {
        XCTAssertEqual(CollectionState(hasSnapshot: false, partial: false, collecting: false, failed: false), .starting)
        XCTAssertEqual(CollectionState(hasSnapshot: true, partial: true, collecting: false, failed: false), .partial)
        XCTAssertEqual(CollectionState(hasSnapshot: true, partial: false, collecting: true, failed: true), .unavailable)
        XCTAssertEqual(CollectionState(hasSnapshot: true, partial: false, collecting: true, failed: false), .refreshing)
        XCTAssertEqual(CollectionState(hasSnapshot: true, partial: false, collecting: false, failed: false), .live)
    }

    func testTightestIncludesScopedWindowsAndSkipsCreditBalances() {
        let limits = Array(ProviderLimits.demo().prefix(2))
        let top = ProviderLimits.hero(from: limits, choice: .tightest)
        XCTAssertEqual(top?.id, "claude")
        XCTAssertEqual(top?.busiestWindow?.percent, 84)
        XCTAssertEqual(limits[1].busiestWindow?.percent, 71)
    }

    func testForecastOnlyBeforeReset() {
        let now = Date()
        func estimate(_ hours: Double) -> Date? {
            ProviderMetric(id: "test", label: "5h", percent: 75, reset: now.addingTimeInterval(7200),
                           forecast: now.addingTimeInterval(3600 * hours)).capBeforeReset(at: now)
        }
        XCTAssertNil(estimate(-1))
        XCTAssertNotNil(estimate(1))
        XCTAssertNil(estimate(2))
        XCTAssertNil(estimate(3))
    }

    func testRivalMustBeImmediatelyAheadOnDailyBoard() {
        let me = WbmLeaderboardEntry(rank: 5, handle: "ME", displayName: "", tokens: 200, todayTokens: 50)
        let leader = WbmLeaderboardEntry(rank: 1, handle: "leader", displayName: "", tokens: 300, todayTokens: 110)
        let next = WbmLeaderboardEntry(rank: 4, handle: "next", displayName: "", tokens: 100, todayTokens: 65)
        let profile = WbmProfile(handle: "me", rank: nil, dailyRank: 5, weeklyRank: nil, totalTokens: nil)
        XCTAssertNil(profile.withLeaderboardContext([leader, me], dailyLeader: leader).nextRankGap)
        XCTAssertEqual(profile.withLeaderboardContext([leader, next, me], dailyLeader: leader).nextRankGap?.tokens, 15)
    }
}

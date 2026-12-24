import XCTest
@testable import BurnBarCore

final class UsageLimitsTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_766_577_600) // 2025-12-24T12:00:00Z

    private func window(_ percent: Double?, _ reset: String? = "2025-12-24T14:00:00Z") -> WindowLimit {
        WindowLimit(label: "session", usedPercent: percent, windowMinutes: 300, resetsAt: reset)
    }

    func testListsEveryReportedWindowInOrder() {
        let claude = ClaudeUsage(
            fiveHour: ClaudeWindow(utilization: 10, resetsAt: nil), sevenDay: ClaudeWindow(utilization: 20, resetsAt: nil),
            scoped: [
                ClaudeScopedLimit(kind: "session", percent: 10, resetsAt: nil, modelName: nil),
                ClaudeScopedLimit(kind: "weekly_scoped", percent: 51, resetsAt: nil, modelName: "Fable"),
            ])
        let limits = UsageLimit.all(
            claude: claude, codex: CodexLimits(present: true, primary: window(30), secondary: window(40)),
            cursor: CursorLimits(present: true, planPercent: 50, renewsAt: nil), now: now)
        XCTAssertEqual(limits.map(\.name), ["Claude 5-hour", "Claude weekly", "Fable weekly", "Codex 5-hour", "Codex weekly", "Cursor plan"])
        XCTAssertEqual(limits.map(\.percent), [10, 20, 51, 30, 40, 50])
        XCTAssertEqual(Set(limits.map(\.id)).count, limits.count)
    }

    func testMissingToolsAndPercentagesAreLeftOut() {
        XCTAssertEqual(UsageLimit.all(claude: nil, codex: nil, cursor: nil, now: now), [])
        XCTAssertEqual(UsageLimit.all(
            claude: nil, codex: CodexLimits(present: true, primary: window(nil), secondary: nil),
            cursor: CursorLimits(present: false, planPercent: 90, renewsAt: nil), now: now), [])
    }

    func testAWindowThatHasResetIsEmptyAgain() {
        let limits = UsageLimit.all(
            claude: nil, codex: CodexLimits(present: true, primary: window(100, "2025-12-24T11:59:59Z"), secondary: window(100)),
            cursor: nil, now: now)
        XCTAssertEqual(limits.map(\.percent), [0, 100])
        XCTAssertNil(limits[0].reset)
        XCTAssertNotNil(limits[1].reset)
    }

    func testLevels() {
        XCTAssertEqual(LimitLevel(percent: nil), .normal)
        XCTAssertEqual(LimitLevel(percent: 79.9), .normal)
        XCTAssertEqual(LimitLevel(percent: 80), .high)
        XCTAssertEqual(LimitLevel(percent: 95), .critical)
        XCTAssertEqual(LimitLevel(percent: 120), .critical)
    }

    func testAlertsOncePerLevelAndOnceAfterAReset() {
        var alerts = LimitAlerts()
        func feed(_ percent: Double) -> [LimitAlerts.Kind] {
            alerts.feed([UsageLimit(tool: "codex", name: "Codex 5-hour", percent: percent, reset: nil)]).map(\.kind)
        }
        XCTAssertEqual(feed(92), []) // nothing to compare with at launch
        XCTAssertEqual(feed(96), [.reached(95)])
        XCTAssertEqual(feed(97), [])
        XCTAssertEqual(feed(2), [.reset])
        XCTAssertEqual(feed(85), [.reached(80)])
        XCTAssertEqual(feed(100), [.reached(95)])
        XCTAssertEqual(feed(0), [.reset])
        XCTAssertEqual(feed(50), [])
        XCTAssertEqual(feed(10), []) // was never high: no reset alert
        XCTAssertEqual(feed(99), [.reached(95)]) // one alert, not two
    }

    func testAlertsTrackEachLimitSeparately() {
        var alerts = LimitAlerts()
        func limit(_ name: String, _ percent: Double) -> UsageLimit { UsageLimit(tool: "codex", name: name, percent: percent, reset: nil) }
        XCTAssertEqual(alerts.feed([limit("a", 10), limit("b", 90)]), [])
        XCTAssertEqual(alerts.feed([limit("a", 81), limit("b", 91)]).map(\.limit.name), ["a"])
    }
}

import XCTest
@testable import BurnBarCore

final class ModelsTests: XCTestCase {
    func testSidecarEventParsing() {
        let snapshot = """
        {"type":"snapshot","summary":{"generatedAt":"2026-08-02T00:00:00Z","today":{"totalTokens":100,"costUSD":1.5},"days":[{"date":"2026-08-02","tokens":100,"costUSD":1.5}],"byToolToday":[{"tool":"claude","tokens":100,"costUSD":1.5}],"partial":false}}
        """
        guard case .snapshot(let s)? = SidecarEvent.parse(line: snapshot) else {
            return XCTFail("snapshot did not parse")
        }
        XCTAssertEqual(s.today.totalTokens, 100)
        XCTAssertEqual(s.byToolToday.first?.tool, "claude")

        let limits = """
        {"type":"limits","limits":{"codex":{"present":true,"capturedAt":null,"planType":"plus","limitId":"codex","primary":{"label":"session","usedPercent":62.5,"windowMinutes":300,"resetsAt":"2026-08-02T11:00:00.000Z","forecastHitAt":null},"secondary":null,"creditsBalance":null,"hasCredits":true,"unlimited":false}}}
        """
        guard case .limits(let l)? = SidecarEvent.parse(line: limits) else {
            return XCTFail("limits did not parse")
        }
        XCTAssertEqual(l.codex.primary?.usedPercent, 62.5)

        XCTAssertNil(SidecarEvent.parse(line: ""))
        XCTAssertNil(SidecarEvent.parse(line: "garbage {"))
        XCTAssertEqual(SidecarEvent.parse(line: #"{"type":"future-thing"}"#), .unknown)
    }

    func testSyncResultParses() {
        XCTAssertEqual(
            SidecarEvent.parse(line: #"{"type":"syncResult","id":"s1","code":3,"output":"{\"error\":\"not-connected\"}"}"#),
            .syncResult(id: "s1", code: 3, output: #"{"error":"not-connected"}"#)
        )
        XCTAssertEqual(SidecarEvent.parse(line: #"{"type":"syncResult","code":0}"#), .unknown)
    }

    func testClaudeUsageDecoding() {
        // Trimmed real response shape from the live endpoint (2026-08-02).
        let json = """
        {"five_hour":{"utilization":43.0,"resets_at":"2026-08-02T00:30:00.698242+00:00"},
         "seven_day":{"utilization":44.0,"resets_at":"2026-08-07T12:00:00.698261+00:00"},
         "seven_day_opus":null,
         "extra_usage":{"is_enabled":false},
         "limits":[
           {"kind":"session","group":"session","percent":43,"resets_at":"2026-08-02T00:30:00.698242+00:00","scope":null,"is_active":true},
           {"kind":"weekly_scoped","group":"weekly","percent":51,"resets_at":"2026-08-07T12:00:00.698494+00:00","scope":{"model":{"id":null,"display_name":"Fable"}}}
         ],
         "unknown_future_field":{"x":1}}
        """
        guard let usage = ClaudeUsage.decode(from: Data(json.utf8)) else {
            return XCTFail("usage did not decode")
        }
        XCTAssertEqual(usage.fiveHour?.utilization, 43.0)
        XCTAssertEqual(usage.sevenDay?.utilization, 44.0)
        XCTAssertEqual(usage.scoped.count, 2)
        XCTAssertEqual(usage.scoped.last?.modelName, "Fable")
        XCTAssertNil(ClaudeUsage.decode(from: Data("not json".utf8)))
    }

    func testLeaderboardDecodesTheLiveResponse() throws {
        let json = #"{"period":"today","generatedAt":"2026-12-24T17:00:00.000Z","rows":[{"rank":1,"handle":"Ada","displayName":"Ada","totalTokens":900,"todayTokens":90}],"extra":true}"#
        let board = try XCTUnwrap(Leaderboard.decode(data: Data(json.utf8)))
        XCTAssertEqual(board.rows, [LeaderboardRow(rank: 1, handle: "Ada", todayTokens: 90)])
        XCTAssertEqual(board.generatedAt, "2026-12-24T17:00:00.000Z")
        XCTAssertNil(Leaderboard.decode(data: Data("[]".utf8)))
    }

    func testLeaderboardShowsTheTopTwoAndTheNearestPeople() {
        let board = Leaderboard(rows: (1...15).map { LeaderboardRow(rank: $0, handle: "p\($0)", todayTokens: 100 - $0) })
        XCTAssertEqual(board.context(for: "P12").map(\.rank), [1, 2, 11, 12, 13])
        XCTAssertEqual(board.context(for: "p15").map(\.rank), [1, 2, 13, 14, 15])
        XCTAssertEqual(board.context(for: "p1").map(\.rank), [1, 2, 3, 4, 5])
        XCTAssertEqual(board.context(for: "missing").map(\.rank), [1, 2, 3, 4, 5])
        XCTAssertEqual(Leaderboard(rows: []).context(for: "p1"), [])
    }

    func testLeaderboardIgnoresDuplicateHandles() {
        let rows = [(1, "a"), (2, "b"), (2, "B"), (3, "c")].map { LeaderboardRow(rank: $0.0, handle: $0.1, todayTokens: 1) }
        XCTAssertEqual(Leaderboard(rows: rows).context(for: "c").map(\.rank), [1, 2, 3])
    }

    func testStandingUsesTodaysRankAndWorksWithoutTheBoard() throws {
        let profile = Data(#"{"rank":12,"dailyRank":3,"weeklyRank":7}"#.utf8)
        let alone = try XCTUnwrap(Standing(handle: "me", profile: profile, board: nil))
        XCTAssertEqual(alone.rank, 3)
        XCTAssertEqual(alone.rows, [])
        XCTAssertNil(try XCTUnwrap(Standing(handle: "me", profile: Data(#"{"rank":12,"dailyRank":null}"#.utf8), board: nil)).rank)
        XCTAssertNil(Standing(handle: "me", profile: Data("[]".utf8), board: nil))
    }
}

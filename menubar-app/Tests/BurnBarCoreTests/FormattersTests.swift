import XCTest
@testable import BurnBarCore

final class FormattersTests: XCTestCase {
    func testCompactTokensMatchesTheWebsite() {
        let expected: [Int: String] = [
            0: "0", 999: "999", 1_234: "1.2K", 2_000: "2.0K", 3_400_000: "3.4M", 148_000_000: "148.0M",
            999_960: "1.0M", 999_960_000: "1.00B", 1_551_502_338: "1.55B", 2_864_722_751: "2.86B",
            1_250_000_000_000: "1.25T", -1_500: "-1.5K",
        ]
        for (tokens, text) in expected { XCTAssertEqual(Formatters.compactTokens(tokens), text) }
        XCTAssertTrue(Formatters.compactTokens(.min).hasPrefix("-"))
    }

    func testUSD() {
        XCTAssertEqual(Formatters.usd(1.5), "$1.50")
        XCTAssertEqual(Formatters.usd(74.9), "$74.90")
        XCTAssertEqual(Formatters.usd(140.52), "$141")
        XCTAssertEqual(Formatters.usd(8_314.2), "$8,314")
        XCTAssertEqual(Formatters.usd(0), "$0")
    }

    func testCountdown() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(Formatters.countdown(to: now.addingTimeInterval(38), from: now), "38s")
        XCTAssertEqual(Formatters.countdown(to: now.addingTimeInterval(14 * 60), from: now), "14m")
        XCTAssertEqual(Formatters.countdown(to: now.addingTimeInterval(2 * 3600 + 14 * 60), from: now), "2h 14m")
        XCTAssertEqual(Formatters.countdown(to: now.addingTimeInterval(26 * 3600), from: now), "1d 2h")
        XCTAssertEqual(Formatters.countdown(to: now.addingTimeInterval(-5), from: now), "now")
        XCTAssertEqual(Formatters.countdown(to: nil, from: now), "—")
    }

    func testParseISOBothForms() {
        // The usage endpoint mixes fractional and plain ISO8601.
        XCTAssertNotNil(Formatters.parseISO("2026-08-02T00:30:00.698242+00:00"))
        XCTAssertNotNil(Formatters.parseISO("2026-08-08T00:00:00Z"))
        XCTAssertNil(Formatters.parseISO("not a date"))
        XCTAssertNil(Formatters.parseISO(nil))
    }

    func testPercentFormattingClampsPresentation() {
        XCTAssertEqual(Formatters.percent(141), "100%")
        XCTAssertEqual(Formatters.percent(-12), "0%")
        XCTAssertNil(Formatters.percent(nil))
        XCTAssertNil(Formatters.percent(.infinity))
    }

    func testDayStartIsMidnightUTCOnTheUsersClock() throws {
        let now = try XCTUnwrap(Formatters.parseISO("2026-12-24T12:00:00Z"))
        let us = Locale(identifier: "en_US")
        func start(_ zone: String) throws -> String? {
            Formatters.dayStart(now: now, timeZone: try XCTUnwrap(TimeZone(identifier: zone)), locale: us)?
                .replacingOccurrences(of: "\u{202F}", with: " ")
        }
        XCTAssertEqual(try start("Asia/Kolkata"), "5:30 AM")
        XCTAssertEqual(try start("America/Los_Angeles"), "4:00 PM")
        XCTAssertNil(try start("UTC"))
    }

    func testDayLabel() {
        XCTAssertEqual(Formatters.dayLabel("2026-12-24"), "\(Calendar.current.shortMonthSymbols[11]) 24")
        XCTAssertEqual(Formatters.dayLabel("2026-13-01"), "2026-13-01")
        XCTAssertEqual(Formatters.dayLabel(""), "")
    }
}

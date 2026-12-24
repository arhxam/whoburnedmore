import Foundation

/// Pure display helpers — unit-tested in BurnBarCoreTests.
public enum Formatters {
    /// 999 → "999", 1_234 → "1.2K", 3_400_000 → "3.4M", 2_864_722_751 → "2.9B".
    /// Trailing ".0" is dropped ("2K", not "2.0K"). Promotes across unit
    /// boundaries when rounding tips it over (999_950_000 → "1B", not "1000M").
    public static func compactTokens(_ n: Int) -> String {
        let sign = n < 0 ? "-" : ""
        // `abs(Int.min)` traps (its magnitude overflows Int); clamp to Int.max.
        let v = n == Int.min ? Double(Int.max) : Double(abs(n))
        let units: [(Double, String)] = [(1_000_000_000, "B"), (1_000_000, "M"), (1_000, "K")]
        for (i, unit) in units.enumerated() {
            guard v >= unit.0 else { continue }
            var scaled = (v / unit.0 * 10).rounded() / 10
            var suffix = unit.1
            if scaled >= 1000, i > 0 {
                // rounding pushed it into the next unit (999.95M → "1000M" → "1B")
                let up = units[i - 1]
                scaled = (v / up.0 * 10).rounded() / 10
                suffix = up.1
            }
            let s = scaled.truncatingRemainder(dividingBy: 1) == 0
                ? String(Int(scaled))
                : String(format: "%.1f", scaled)
            return "\(sign)\(s)\(suffix)"
        }
        return "\(sign)\(Int(v))"
    }

    public static func usd(_ v: Double) -> String {
        v >= 100 ? String(format: "$%.0f", v) : String(format: "$%.2f", v)
    }

    /// A limit may briefly report above 100 after the provider has exhausted it.
    /// Never render more than 100%.
    public static func percent(_ value: Double?) -> String? {
        guard let value, value.isFinite else { return nil }
        return "\(Int(min(max(value, 0), 100).rounded()))%"
    }

    /// "2h 14m", "14m", "38s"; nil → "—", past/zero → "now".
    public static func countdown(to date: Date?, from now: Date = Date()) -> String {
        guard let date else { return "—" }
        let s = Int(date.timeIntervalSince(now).rounded())
        if s <= 0 { return "now" }
        if s < 60 { return "\(s)s" }
        let m = s / 60
        if m < 60 { return "\(m)m" }
        let h = m / 60
        let dayH = 24
        if h < dayH { return "\(h)h \(m % 60)m" }
        return "\(h / dayH)d \(h % dayH)h"
    }

    /// The leaderboard's day starts at 00:00 UTC. This is that moment on the
    /// user's own clock ("5:30 AM"), or nil when it is their midnight too.
    public static func dayStart(now: Date = Date(), timeZone: TimeZone = .current, locale: Locale = .current) -> String? {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        var local = utc
        local.timeZone = timeZone
        let start = utc.startOfDay(for: now)
        guard local.startOfDay(for: start) != start else { return nil }
        var style = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale)
        style.timeZone = timeZone
        return start.formatted(style)
    }

    /// "2026-12-24" → "Dec 24". The date is already a calendar day: no time zone.
    public static func dayLabel(_ date: String) -> String {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, (1...12).contains(parts[1]) else { return date }
        return "\(Calendar.current.shortMonthSymbols[parts[1] - 1]) \(parts[2])"
    }

    /// ISO8601 with or without fractional seconds (the usage endpoint mixes both).
    public static func parseISO(_ s: String?) -> Date? {
        guard let s else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = fractional.date(from: s) { return d }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: s)
    }
}

import Foundation

/// Pure display helpers — unit-tested in BurnBarCoreTests.
public enum Formatters {
    /// 999 → "999", 1_234 → "1.2K", 148_000_000 → "148.0M", 1_551_502_338 → "1.55B":
    /// written like the website, so the same total reads the same in both places.
    public static func compactTokens(_ n: Int) -> String {
        let sign = n < 0 ? "-" : ""
        let v = Double(n.magnitude)
        let units: [(Double, String, Int)] = [(1e12, "T", 2), (1e9, "B", 2), (1e6, "M", 1), (1e3, "K", 1)]
        for (i, (size, suffix, digits)) in units.enumerated() where v >= size {
            let text = String(format: "%.\(digits)f", v / size)
            // 999,960,000 rounds to 1000.0M: say 1.00B.
            if text.hasPrefix("1000"), i > 0 { return "\(sign)\(units[i - 1].2 == 2 ? "1.00" : "1.0")\(units[i - 1].1)" }
            return "\(sign)\(text)\(suffix)"
        }
        return "\(sign)\(Int(v))"
    }

    /// Whole dollars from $100, cents below: "$8,314", "$74.90", "$0".
    public static func usd(_ v: Double) -> String {
        let digits = v >= 100 || v == 0 ? 0 : 2
        return "$" + v.formatted(.number.precision(.fractionLength(digits)).locale(Locale(identifier: "en_US")))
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

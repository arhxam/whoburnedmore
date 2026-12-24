import XCTest
@testable import BurnBarCore

@MainActor
final class SettingsStoreTests: XCTestCase {
    private func store(_ values: [String: Any] = [:]) throws -> (SettingsStore, UserDefaults) {
        let name = "SettingsStoreTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        values.forEach { defaults.set($1, forKey: $0) }
        return (SettingsStore(defaults: defaults), defaults)
    }

    func testANewInstallSharesNothingAndAsksForNothing() throws {
        let (s, _) = try store()
        XCTAssertEqual(s.menuBarValue, .tokens)
        XCTAssertFalse(s.syncEnabled)
        XCTAssertFalse(s.claudeLimitsEnabled)
        XCTAssertFalse(s.notificationsEnabled)
        XCTAssertFalse(s.setupDone)
    }

    func testChoicesSurviveARelaunch() throws {
        let (s, defaults) = try store()
        s.menuBarValue = .cost
        s.syncEnabled = true
        s.claudeLimitsEnabled = true
        s.notificationsEnabled = true
        s.setupDone = true
        let again = SettingsStore(defaults: defaults)
        XCTAssertEqual(again.menuBarValue, .cost)
        XCTAssertTrue(again.syncEnabled && again.claudeLimitsEnabled && again.notificationsEnabled && again.setupDone)
    }

    func testTheOldSlotsBecomeTheClosestValue() throws {
        func value(_ count: Int, _ slots: String...) throws -> MenuBarValue {
            var old: [String: Any] = ["menubar.itemCount": count, "onboarding.done": true]
            for (i, slot) in slots.enumerated() { old["menubar.metricSlot\(i + 1)"] = slot }
            return try store(old).0.menuBarValue
        }
        XCTAssertEqual(try value(1, "todayTokens"), .tokens)
        XCTAssertEqual(try value(2, "todayTokens", "sessionPercent"), .tokensAndLimit)
        XCTAssertEqual(try value(1, "todayTokens", "sessionPercent"), .tokens) // slot 2 was hidden
        XCTAssertEqual(try value(1, "todayCost"), .cost)
        XCTAssertEqual(try value(1, "weeklyPercent"), .limit)
        XCTAssertEqual(try value(0), .icon)
        XCTAssertEqual(try value(1, "somethingElse"), .tokens)
    }

    func testTheOlderTextModeBecomesTheClosestValue() throws {
        let modes: [String: MenuBarValue] = [
            "todayTokens": .tokens, "todayCost": .cost, "limitPercent": .limit,
            "tokensPlusLimit": .tokensAndLimit, "iconOnly": .icon,
        ]
        for (mode, value) in modes {
            XCTAssertEqual(try store(["menubar.textMode": mode]).0.menuBarValue, value, mode)
        }
    }

    func testPermissionsAreNeverTurnedOnByAnUpdate() throws {
        // v0.7 and later stored a choice, or left it off.
        let (declined, _) = try store(["onboarding.done": true, "menubar.itemCount": 1, "permissions.claudeLimits": false])
        XCTAssertFalse(declined.claudeLimitsEnabled)
        XCTAssertFalse(declined.notificationsEnabled)
        let (noAlerts, alertDefaults) = try store([
            "onboarding.done": true, "menubar.itemCount": 1, "permissions.notifications": true, "notify.thresholds": false,
        ])
        XCTAssertFalse(noAlerts.notificationsEnabled)
        noAlerts.notificationsEnabled = true // a later choice wins over the old one
        XCTAssertTrue(SettingsStore(defaults: alertDefaults).notificationsEnabled)
        // Before v0.7 both features were simply on.
        let (before07, defaults) = try store(["onboarding.done": true])
        XCTAssertTrue(before07.claudeLimitsEnabled && before07.notificationsEnabled)
        XCTAssertTrue(SettingsStore(defaults: defaults).claudeLimitsEnabled)
    }

    func testMenuBarText() {
        let today = TotalsLine(totalTokens: 114_130_920, costUSD: 140.52)
        XCTAssertEqual(MenuBarValue.tokens.text(today: today, highestLimit: 43), "114.1M")
        XCTAssertEqual(MenuBarValue.cost.text(today: today, highestLimit: nil), "$141")
        XCTAssertEqual(MenuBarValue.limit.text(today: today, highestLimit: 43.4), "43%")
        XCTAssertEqual(MenuBarValue.limit.text(today: today, highestLimit: nil), "114.1M")
        XCTAssertEqual(MenuBarValue.tokensAndLimit.text(today: today, highestLimit: 43), "114.1M · 43%")
        XCTAssertEqual(MenuBarValue.tokensAndLimit.text(today: today, highestLimit: nil), "114.1M")
        XCTAssertNil(MenuBarValue.icon.text(today: today, highestLimit: 43))
        XCTAssertNil(MenuBarValue.tokens.text(today: nil, highestLimit: 43))
        XCTAssertNil(MenuBarValue.tokensAndLimit.text(today: nil, highestLimit: nil))
    }
}

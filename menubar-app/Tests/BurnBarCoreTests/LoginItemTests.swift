import XCTest
@testable import BurnBarCore

@MainActor
final class LoginItemTests: XCTestCase {
    func testRegistrationWaitsForApprovalAndTracksExternalChanges() {
        var status = LoginItem.Status.notRegistered
        var requests = 0
        let item = LoginItem(read: { status }, register: {
            requests += 1
            status = .requiresApproval
        }, unregister: { status = .notRegistered })
        XCTAssertEqual(requests, 0)
        item.setEnabled(true)
        XCTAssertEqual(item.status, .requiresApproval)
        item.setEnabled(true)
        XCTAssertEqual(requests, 1)
        status = .enabled
        item.refresh()
        XCTAssertEqual(item.status, .enabled)
        status = .requiresApproval
        item.refresh()
        item.setEnabled(false)
        XCTAssertEqual(item.status, .notRegistered)
        XCTAssertEqual(requests, 1)
    }

    func testFailureLeavesActualStateAndAllowsRetry() {
        var status = LoginItem.Status.notRegistered
        var failing = true
        let item = LoginItem(read: { status }, register: {
            if failing { throw CocoaError(.fileNoSuchFile) }
            status = .enabled
        }, unregister: { throw CocoaError(.fileWriteNoPermission) })
        item.setEnabled(true)
        XCTAssertEqual(item.status, .notRegistered)
        XCTAssertNotNil(item.failure)
        failing = false
        item.setEnabled(true)
        XCTAssertNil(item.failure)
        XCTAssertEqual(item.status, .enabled)
        item.setEnabled(false)
        XCTAssertNotNil(item.failure)
        XCTAssertEqual(item.status, .enabled)
    }
}

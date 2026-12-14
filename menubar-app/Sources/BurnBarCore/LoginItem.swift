import Combine
import ServiceManagement

/// macOS owns login-item state. A successful registration may still need
/// approval, and the user can revoke that approval outside the app.
@MainActor
public final class LoginItem: ObservableObject {
    public typealias Status = SMAppService.Status
    public static let shared = LoginItem(
        read: { SMAppService.mainApp.status },
        register: { try SMAppService.mainApp.register() },
        unregister: { try SMAppService.mainApp.unregister() }
    )

    @Published public private(set) var status: Status
    @Published public private(set) var failure: String?
    private let read: () -> Status
    private let register: () throws -> Void
    private let unregister: () throws -> Void

    init(read: @escaping () -> Status, register: @escaping () throws -> Void, unregister: @escaping () throws -> Void) {
        self.read = read
        self.register = register
        self.unregister = unregister
        status = read()
    }

    public func refresh() {
        let current = read()
        if current != status {
            status = current
            failure = nil
        }
    }

    public func setEnabled(_ enabled: Bool) {
        refresh()
        failure = nil
        if enabled && (status == .enabled || status == .requiresApproval) { return }
        if !enabled && status != .enabled && status != .requiresApproval { return }
        do {
            try (enabled ? register : unregister)()
            refresh()
        } catch {
            refresh()
            failure = error.localizedDescription
        }
    }
}

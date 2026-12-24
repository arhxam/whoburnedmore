import BurnBarCore
import UserNotifications

/// Limit notifications. Best effort: the dashboard shows the same state.
@MainActor
final class Notifier {
    func requestPermission(completion: @escaping @MainActor (Bool) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            Task { @MainActor in completion(granted) }
        }
    }

    func deliver(_ alert: LimitAlerts.Alert) {
        let content = UNMutableNotificationContent()
        switch alert.kind {
        case .reached(let level):
            content.title = "\(alert.limit.name) limit \(Formatters.percent(alert.limit.percent) ?? "") used"
            if let reset = alert.limit.reset { content.body = "Resets in \(Formatters.countdown(to: reset))." }
            if level >= 95 { content.sound = .default }
        case .reset:
            content.title = "\(alert.limit.name) limit has reset"
        }
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: alert.limit.id, content: content, trigger: nil)
        )
    }
}

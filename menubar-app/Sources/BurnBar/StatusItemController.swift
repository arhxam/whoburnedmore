import AppKit
import BurnBarCore
import Combine
import SwiftUI

/// The flame and value in the menu bar, and the dashboard that opens under it.
@MainActor
final class StatusItemController: NSObject, NSPopoverDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let popover = NSPopover()
    private let model: AppModel
    private var observation: AnyCancellable?
    private var shown: (text: String?, level: LimitLevel)?
    private var closedAt = Date.distantPast

    init(model: AppModel, updates: UpdateController, openSettings: @escaping () -> Void) {
        self.model = model
        super.init()

        let dashboard = NSHostingController(rootView: DashboardView(
            model: model, settings: model.settings, updates: updates,
            openSettings: { [weak self] in
                self?.popover.close()
                openSettings()
            }
        ))
        dashboard.sizingOptions = .preferredContentSize
        popover.contentViewController = dashboard
        popover.behavior = .transient
        popover.animates = false
        popover.appearance = NSAppearance(named: .darkAqua)
        popover.delegate = self

        item.button?.target = self
        item.button?.action = #selector(toggle)
        // Open on press, like the system's own menu bar items.
        item.button?.sendAction(on: .leftMouseDown)
        item.button?.setAccessibilityLabel("whoburnedmore")

        observation = model.objectWillChange.merge(with: model.settings.objectWillChange)
            .debounce(for: .milliseconds(50), scheduler: RunLoop.main)
            .sink { [weak self] _ in self?.updateItem() }
        updateItem()
    }

    @objc private func toggle() {
        // Pressing the icon while the dashboard is open closes it as an outside
        // click first; that press must not open it again.
        if popover.isShown || Date().timeIntervalSince(closedAt) < 0.2 {
            popover.close()
        } else {
            open()
        }
    }

    func open() {
        guard let button = item.button, !popover.isShown else { return }
        NSApp.activate(ignoringOtherApps: true)
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
        model.refreshIfStale()
    }

    func popoverDidClose(_ notification: Notification) { closedAt = Date() }

    private func updateItem() {
        item.button?.toolTip = model.limits.max { $0.percent < $1.percent }
            .map { "\($0.name): \(Formatters.percent($0.percent) ?? "") used" }
        let level = LimitLevel(percent: model.highestLimit)
        let text = model.menuBarText
        guard shown == nil || shown! != (text, level) else { return }
        shown = (text, level)

        let color: NSColor? = switch level {
        case .normal: nil
        case .high: .systemOrange
        case .critical: .systemRed
        }
        var symbol = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
        if let color { symbol = symbol.applying(.init(paletteColors: [color])) }
        let image = NSImage(systemSymbolName: level == .normal ? "flame" : "flame.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(symbol)
        image?.isTemplate = color == nil
        item.button?.image = image
        item.button?.imagePosition = text == nil ? .imageOnly : .imageLeading
        item.button?.attributedTitle = NSAttributedString(string: text.map { " \($0)" } ?? "", attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium),
            .foregroundColor: color ?? .controlTextColor,
        ])
    }
}

import AppKit
import BurnBarCore
import SwiftUI

@MainActor
final class IslandPresentationModel: ObservableObject {
    @Published var state: IslandPresentationState
    @Published var layout: IslandLayout

    init(state: IslandPresentationState = .dormant, layout: IslandLayout) {
        self.state = state
        self.layout = layout
    }
}

/// A transparent trigger while idle, one value on hover, and a purpose-built
/// compact dashboard after click. Nothing is permanently placed beside the
/// system menu-bar items.
struct IslandSurfaceView: View {
    @Environment(\.accessibilityReduceMotion) private var accessibilityReduceMotion
    @ObservedObject var presentation: IslandPresentationModel
    @ObservedObject var model: AppModel
    @ObservedObject var settings: SettingsStore
    let onToggle: () -> Void
    var renderStatic = false
    /// Live panels each render ONE state permanently. The dashboard panel keeps
    /// its view tree built and laid out while hidden, so a click only has to
    /// order the window in instead of constructing the whole dashboard first.
    /// nil (screenshots) follows `presentation.state`.
    var fixedState: IslandPresentationState?

    private var displayState: IslandPresentationState { fixedState ?? presentation.state }
    private var expanded: Bool { displayState == .expanded }
    private var revealed: Bool { displayState == .revealed }
    /// A permanently mounted dashboard must not tick its countdowns while hidden.
    private var hidden: Bool { fixedState != nil && presentation.state != fixedState }

    var body: some View {
        ZStack(alignment: .top) {
            if expanded {
                IslandBackground(hasNotch: presentation.layout.hasNotch)
                    .fill(Color.black)
                expandedContent
                    .transition(.opacity.combined(with: .move(edge: .top)))
            } else if revealed {
                compactContent
                    .transition(.opacity.combined(with: .move(edge: .top)))
            } else {
                Color.clear
            }
        }
        .environmentObject(model)
        .environmentObject(settings)
        .environment(\.countdownsPaused, hidden)
        .environment(\.colorScheme, .dark)
        .contentShape(Rectangle())
        .accessibilityElement(children: .contain)
        .accessibilityLabel(expanded ? "whoburnedmore dashboard" : "whoburnedmore hover value")
        .animation(
            fixedState != nil
                ? nil
                : (accessibilityReduceMotion
                    ? .linear(duration: 0.01)
                    : .spring(response: 0.34, dampingFraction: 0.86)),
            value: presentation.state
        )
    }

    private var compactContent: some View {
        Button(action: onToggle) {
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                Text(model.islandMetricText ?? "—")
                    .font(.system(size: 12, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(limitColor(model.worstPercent, warn: settings.warnThreshold, critical: settings.criticalThreshold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .padding(.horizontal, 13)
                    .frame(minWidth: 62, minHeight: 30)
                    .background(Color.black, in: Capsule())
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open whoburnedmore, \(model.islandMetricText ?? "no value")")
        .accessibilityHint("Expands from the camera area")
    }

    private var expandedContent: some View {
        VStack(spacing: 0) {
            IslandHeader(model: model, onCollapse: onToggle)
                .padding(.top, presentation.layout.notchFrame?.height ?? 4)
            Divider()
            if renderStatic {
                GeometryReader { viewport in
                    dashboard.fixedSize(horizontal: false, vertical: true)
                        .frame(width: viewport.size.width, height: viewport.size.height, alignment: .top)
                        .clipped()
                }
            } else {
                ScrollView { dashboard }
            }
            Divider()
            HStack(spacing: 16) {
                Button { openSettings(nil) } label: { Label("Settings", systemImage: "gearshape") }
                    .keyboardShortcut(",")
                Spacer()
                Button {
                    let web = ProcessInfo.processInfo.environment["WHOBURNEDMORE_WEB"] ?? "https://whoburnedmore.com"
                    if let url = URL(string: web) { NSWorkspace.shared.open(url) }
                } label: { Label("Website", systemImage: "arrow.up.right") }
                Button { NSApp.terminate(nil) } label: {
                    Image(systemName: "power").frame(width: 24, height: 24)
                }
                .help("Quit whoburnedmore").accessibilityLabel("Quit whoburnedmore")
            }
            .buttonStyle(.plain).font(.callout).foregroundStyle(.secondary)
            .padding(.horizontal, 20).frame(height: 44)
        }
        .clipShape(IslandBackground(hasNotch: presentation.layout.hasNotch))
    }

    private var dashboard: some View {
        VStack(spacing: 0) {
            DashboardReminders {
                onToggle()
                OnboardingWindow.show(model: model, settings: settings)
            }
            IslandDashboard(model: model, settings: settings, openSettings: openSettings)
                .frame(maxWidth: .infinity, alignment: .top)
        }
    }

    private func openSettings(_ pane: SettingsRootView.Pane?) {
        onToggle()
        SettingsWindow.show(model: model, settings: settings, pane: pane)
    }
}

private struct IslandHeader: View {
    @ObservedObject var model: AppModel
    let onCollapse: () -> Void

    private var status: (String, Color) {
        switch model.collectionState {
        case .starting: return ("Reading local usage…", .secondary)
        case .refreshing: return ("Refreshing usage…", .secondary)
        case .partial: return ("Some usage is unavailable", .orange)
        case .unavailable: return (model.summary == nil ? "Collector unavailable" : "Showing last known usage", .orange)
        case .live:
            let time = model.lastUpdatedAt?.formatted(date: .omitted, time: .standard) ?? "now"
            return ("Local usage · checked \(time)", .green)
        }
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(nsImage: BurnBarBrandIcon.image)
                .resizable().interpolation(.high).frame(width: 34, height: 34)
                .clipShape(RoundedRectangle(cornerRadius: 8)).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text("whoburnedmore").font(.system(size: 15, weight: .semibold))
                HStack(spacing: 5) {
                    Circle().fill(status.1).frame(width: 6, height: 6)
                    Text(status.0).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            Button { model.refreshNow() } label: {
                Image(systemName: "arrow.clockwise").frame(width: 28, height: 28)
            }
            .disabled(model.collecting).help("Refresh usage").accessibilityLabel("Refresh usage")
            .keyboardShortcut("r")
            Button(action: onCollapse) {
                Image(systemName: "chevron.up").frame(width: 28, height: 28)
                    .background(Color.white.opacity(0.1), in: Circle())
            }
            .help("Close dashboard").accessibilityLabel("Close dashboard")
        }
        .buttonStyle(.plain).padding(.horizontal, 18).frame(height: 60)
    }
}

private struct IslandDashboard: View {
    @ObservedObject var model: AppModel
    @ObservedObject var settings: SettingsStore
    let openSettings: (SettingsRootView.Pane?) -> Void
    @State private var showModels = false
    @State private var showRanks = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if settings.showBurn {
                if let summary = model.summary {
                    overview(summary)
                    IslandBurnChart(days: summary.days)
                } else {
                    Label(model.collectionFailed ? "Refresh to retry local tracking." : "Reading usage from your tools…",
                          systemImage: "chart.bar.fill")
                        .foregroundStyle(.secondary).frame(height: 66)
                }
            }
            if settings.showLimits {
                if settings.showBurn { Divider() }
                limitsSection
            }
            if settings.showTools {
                if settings.showBurn || settings.showLimits { Divider() }
                toolsSection
            }
            if settings.showWbm {
                if settings.showBurn || settings.showLimits || settings.showTools { Divider() }
                leaderboardSection
            }
            if !settings.showBurn && !settings.showLimits && !settings.showTools && !settings.showWbm {
                Text("All dashboard sections are hidden.").foregroundStyle(.secondary)
                Button("Choose sections") { openSettings(.popover) }
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 16)
    }

    private func overview(_ summary: Summary) -> some View {
        HStack(alignment: .top, spacing: 12) {
            metricColumn(label: "Today (UTC)", totals: summary.today)
            metricColumn(label: "Last 7 days", totals: summary.week)
            if settings.showStreak {
                VStack(alignment: .trailing, spacing: 3) {
                    sectionLabel("Streak")
                    HStack(spacing: 4) {
                        if model.streakDays > 0 { BurnFlame(size: 16) }
                        Text("\(model.streakDays)\(model.streakDays == summary.days.count && model.streakDays > 0 ? "+" : "")")
                            .font(.system(size: 23, weight: .semibold, design: .rounded))
                    }
                    Text(streakDetail).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var streakDetail: String {
        if model.streakDays == 0 { return "start today" }
        if model.streakDays == 1 { return "active day" }
        return "active days"
    }

    private func metricColumn(label: String, totals: TotalsLine) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            sectionLabel(label)
            Text(Formatters.compactTokens(totals.totalTokens))
                .font(.system(size: 23, weight: .semibold, design: .rounded)).monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.7)
                .accessibilityLabel("\(totals.totalTokens.formatted()) tokens")
            Text("Est. \(Formatters.usd(totals.costUSD))")
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .help("\(totals.totalTokens.formatted()) tokens · estimated API cost, not a bill")
    }

    private var limitsSection: some View {
        let limits = model.providerLimits
        let primary = ProviderLimits.hero(from: limits, choice: PrimaryChoice(rawValue: settings.primaryProvider))
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                sectionLabel("Limits used")
                if settings.showStatusDot { StatusDots() }
                Spacer()
                Text("Resets in").font(.caption).foregroundStyle(.secondary)
                Button("Manage") { openSettings(.providers) }.buttonStyle(.plain).font(.caption)
                    .foregroundStyle(.secondary).frame(width: 111, alignment: .trailing)
            }
            if limits.isEmpty {
                if settings.providerClaude && !settings.claudeLimitsEnabled {
                    Button("Set up Claude limits…") { openSettings(.general) }
                        .buttonStyle(.plain).foregroundStyle(.orange).font(.callout)
                } else {
                    Text("No active usage windows from visible providers.")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            if let primary { WindowRow(provider: primary, pinned: true) }
            ForEach(limits.filter { $0.id != primary?.id }) { provider in
                WindowRow(provider: provider, pinned: false)
            }
        }
    }

    private var toolsSection: some View {
        let rows = model.summary?.byToolToday.filter { settings.providerEnabled($0.tool) } ?? []
        let models = model.summary?.topModelsToday ?? []
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                sectionLabel("Tools today")
                Spacer()
                if !models.isEmpty {
                    Button {
                        showModels.toggle()
                    } label: {
                        Text(showModels ? "Hide models" : "Top models")
                        Image(systemName: showModels ? "chevron.up" : "chevron.down")
                    }
                    .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    .help("Top models across all tools today")
                }
            }
            if rows.isEmpty {
                if model.summary == nil {
                    Text(model.collectionFailed ? "Local usage unavailable" : "Looking for tools…")
                } else if model.summary?.byToolToday.isEmpty == true {
                    Text("Use a coding tool to see today’s breakdown.")
                } else {
                    Button("Show hidden providers…") { openSettings(.providers) }.buttonStyle(.plain)
                }
            }
            ForEach(rows) { row in
                HStack(spacing: 8) {
                    ProviderMark(id: row.tool, size: 14)
                    Text(AppModel.prettyProvider(row.tool)).foregroundStyle(.primary).lineLimit(1)
                    Spacer()
                    Text(Formatters.usd(row.costUSD)).foregroundStyle(.secondary)
                    Text(Formatters.compactTokens(row.tokens)).fontWeight(.medium)
                        .frame(minWidth: 60, alignment: .trailing)
                }
                .monospacedDigit()
                .help("\(row.tokens.formatted()) tokens · estimated \(Formatters.usd(row.costUSD))")
            }
            if showModels {
                sectionLabel("Top models · all tools")
                ForEach(models) { row in
                    HStack {
                        Text(row.model).lineLimit(1).truncationMode(.middle)
                        Spacer()
                        Text(Formatters.compactTokens(row.tokens)).monospacedDigit()
                    }.foregroundStyle(.secondary)
                }
            }
        }.font(.callout)
    }

    @ViewBuilder private var leaderboardSection: some View {
        switch model.wbmState {
        case .ready(let profile):
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    sectionLabel("Today’s leaderboard")
                    Spacer()
                    syncControl
                }
                Button { showRanks.toggle() } label: {
                    HStack {
                        Text("Your rank")
                        Text(profile.dailyRank.map { "#\($0)" } ?? "Unranked").bold().foregroundStyle(.orange)
                        Spacer()
                        if let leader = profile.dailyLeader { Text("Leader  @\(leader.handle)").lineLimit(1) }
                        Image(systemName: showRanks ? "chevron.up" : "chevron.down")
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain)
                if settings.showRival, let gap = profile.nextRankGap {
                    Text("@\(gap.handle) is \(Formatters.compactTokens(gap.tokens)) tokens ahead")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if showRanks {
                    Text("Usage and ranks reset at 00:00 UTC worldwide.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    ForEach(profile.leaderboardContext) { row in
                        HStack {
                            Text("#\(row.rank)").frame(minWidth: 30, alignment: .leading)
                            Text("@\(row.handle)").lineLimit(1)
                            Spacer()
                            Text(Formatters.compactTokens(row.todayTokens))
                        }
                        .monospacedDigit().foregroundStyle(row.id == profile.handle.lowercased() ? Color.orange : .secondary)
                    }
                    Button("Open my profile") {
                        if let url = WbmClient.profileURL() { NSWorkspace.shared.open(url) }
                    }
                }
            }.font(.callout)
        case .noAccount:
            accountRow(model.signInCleared ? "Sign-in expired" : "Today’s leaderboard",
                       detail: model.signInCleared ? "Reconnect to resume syncing" : "Connect an account to see your rank")
        case .signedInSyncOff(let handle):
            accountRow(WbmClient.signedInTitle(handle), detail: settings.syncEnabled ? "Checking your rank…" : "Leaderboard sync is off")
        case .offline(let handle):
            HStack {
                Text("@\(handle) · Leaderboard offline").lineLimit(1)
                Spacer()
                Button("Retry") { Task { await model.refreshRemote() } }
            }
        }
    }

    private func accountRow(_ title: String, detail: String) -> some View {
        Button { openSettings(.account) } label: {
            HStack(spacing: 10) {
                Image(systemName: "trophy.fill").foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.callout.weight(.medium)).lineLimit(1)
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    @ViewBuilder private var syncControl: some View {
        HStack(spacing: 6) {
            switch model.leaderboardSyncState {
            case .syncing: Text("Syncing…")
            case .failed(let message): Text(message).foregroundStyle(.orange)
            case .synced(let time): Text(time.formatted(date: .omitted, time: .shortened))
            case .waiting: Text("Waiting")
            case .off: Text("Off")
            }
            Button("Sync now") { Task { await model.syncLeaderboardNow() } }
                .buttonStyle(.plain).foregroundStyle(.orange)
                .disabled(model.leaderboardSyncState == .syncing)
        }.font(.caption).foregroundStyle(.secondary)
    }
}

private func sectionLabel(_ text: String) -> some View {
    Text(text.uppercased()).font(.system(size: 10, weight: .semibold))
        .tracking(0.7).foregroundStyle(.secondary)
}

private struct WindowRow: View {
    @EnvironmentObject private var settings: SettingsStore
    let provider: ProviderLimit
    let pinned: Bool
    @State private var expanded = false

    var body: some View {
        let main = provider.busiestWindow ?? provider.headline
        let more = provider.metrics.filter { $0.id != main?.id }
        VStack(alignment: .leading, spacing: 7) {
            if let main {
                Button { expanded.toggle() } label: {
                    HStack(spacing: 7) {
                        ProviderChip(id: provider.id)
                        Text(provider.name).fontWeight(.medium).lineLimit(1)
                        if pinned { Image(systemName: "pin.fill").foregroundStyle(.orange) }
                        metric(main)
                        if !more.isEmpty {
                            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .allowsHitTesting(!more.isEmpty)
                .help(more.isEmpty ? provider.name : (expanded ? "Hide other windows" : "Show all windows and balances"))
                if settings.showForecast, let hit = main.capBeforeReset(at: Date()), hit.timeIntervalSinceNow < 43200 {
                    Text("At this pace, limit around \(hit.formatted(date: .omitted, time: .shortened))")
                        .font(.caption).foregroundStyle(.orange).padding(.leading, 27)
                }
                if expanded {
                    ForEach(more) { item in
                        HStack(spacing: 7) { metric(item) }
                            .padding(.leading, 27).padding(.trailing, 16)
                    }
                }
            }
        }
        .font(.callout)
    }

    @ViewBuilder private func metric(_ item: ProviderMetric) -> some View {
        Text(item.label).foregroundStyle(.secondary).lineLimit(1)
        Spacer(minLength: 0)
        if let reset = item.reset {
            LiveResetCountdown(reset: reset).font(.caption).foregroundStyle(.secondary)
                .help("Resets \(reset.formatted())").accessibilityLabel("Resets in \(Formatters.countdown(to: reset))")
        }
        if let percent = item.percent {
            MiniBar(percent: percent).frame(width: 50)
            Text(Formatters.percent(percent) ?? "—")
                .fontWeight(.semibold).monospacedDigit().frame(width: 36, alignment: .trailing)
                .foregroundStyle(limitColor(percent, warn: settings.warnThreshold, critical: settings.criticalThreshold))
        } else {
            Text(item.note ?? "Unavailable").lineLimit(1)
        }
    }
}

private struct IslandBurnChart: View {
    let days: [DayPoint]
    @State private var cost = false
    @State private var hovered: String?
    @State private var selected: String?

    private var focus: DayPoint? {
        days.first { $0.date == (hovered ?? selected) } ?? days.last
    }

    private func amount(_ day: DayPoint) -> Double {
        cost ? day.costUSD : Double(day.tokens)
    }

    private func dateLabel(_ day: DayPoint) -> String {
        if day.date == days.last?.date { return "Today" }
        let parts = day.date.split(separator: "-")
        guard parts.count == 3, let month = Int(parts[1]), (1...12).contains(month),
              let number = Int(parts[2]) else { return day.date }
        return "\(Calendar.current.shortMonthSymbols[month - 1]) \(number)"
    }

    var body: some View {
        let peak = max(days.map(amount).max() ?? 0, 0.01)
        VStack(spacing: 8) {
            HStack {
                sectionLabel("14 days")
                Spacer()
                HStack(spacing: 2) {
                    choice("Tokens", dollars: false)
                    choice("Est. cost", dollars: true)
                }
                .padding(2).background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 7))
            }
            HStack(alignment: .bottom, spacing: 0) {
                ForEach(days, id: \.date) { day in
                    let active = focus?.date == day.date
                    let height = max(0, amount(day)) / peak * 52
                    Button { selected = selected == day.date ? nil : day.date } label: {
                        VStack(spacing: 4) {
                            RoundedRectangle(cornerRadius: 3)
                                .fill(active ? Color.orange : Color.orange.opacity(0.5))
                                .frame(height: max(2, height))
                                .opacity(height > 0 ? 1 : 0.4)
                                .padding(.horizontal, 3)
                                .frame(height: 52, alignment: .bottom)
                            Text(String(day.date.suffix(2)))
                                .font(.system(size: 10, weight: .medium)).monospacedDigit()
                                .foregroundStyle(active ? Color.orange : .secondary)
                        }.frame(maxWidth: .infinity).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { inside in
                        if inside { hovered = day.date }
                        else if hovered == day.date { hovered = nil }
                    }
                    .accessibilityLabel("\(day.date), \(day.tokens.formatted()) tokens, estimated \(Formatters.usd(day.costUSD))")
                }
            }
            if let day = focus {
                HStack(spacing: 4) {
                    Text(dateLabel(day)).foregroundStyle(.orange)
                    Spacer()
                    Text(day.tokens.formatted())
                    Text("tokens  ·  Est. \(Formatters.usd(day.costUSD))").foregroundStyle(.secondary)
                }
                .monospacedDigit().font(.caption).lineLimit(1).minimumScaleFactor(0.85)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Color(white: 0.085), in: RoundedRectangle(cornerRadius: 12))
    }

    private func choice(_ title: String, dollars: Bool) -> some View {
        Button { cost = dollars } label: {
            Text(title).font(.caption.weight(.medium))
                .foregroundStyle(cost == dollars ? .primary : .secondary)
                .padding(.horizontal, 9).padding(.vertical, 3)
                .background(Color.white.opacity(cost == dollars ? 0.14 : 0), in: RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(cost == dollars ? .isSelected : [])
    }
}

private struct IslandBackground: Shape {
    let hasNotch: Bool

    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(
            topLeadingRadius: hasNotch ? 0 : 18,
            bottomLeadingRadius: 24,
            bottomTrailingRadius: 24,
            topTrailingRadius: hasNotch ? 0 : 18,
            style: .continuous
        ).path(in: rect)
    }
}

private enum BurnBarBrandIcon {
    static let image: NSImage = {
        guard let url = Bundle.main.url(forResource: "apple-icon", withExtension: "png"),
              let image = NSImage(contentsOf: url) else {
            return NSApplication.shared.applicationIconImage
        }
        return image
    }()
}

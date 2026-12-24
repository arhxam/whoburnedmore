import BurnBarCore
import SwiftUI

/// Everything in one column: today, the last two weeks, tools, limits, rank.
struct DashboardView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var settings: SettingsStore
    @ObservedObject var updates: UpdateController
    let openSettings: () -> Void

    private static let width: CGFloat = 360
    @State private var contentHeight: CGFloat = 400
    @State private var showAllTools = false

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let version = updates.availableVersion {
                        Button("Update to \(version)") { updates.check() }
                            .buttonStyle(.borderedProminent).tint(.orange).disabled(!updates.canCheck)
                    }
                    usage
                    if !tools.isEmpty { toolsSection }
                    if showsLimits { limitsSection }
                    leaderboardSection
                }
                .padding(16)
                .background(GeometryReader { proxy in
                    Color.clear.preference(key: ContentHeight.self, value: proxy.size.height)
                })
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(contentHeight, (NSScreen.main?.visibleFrame.height ?? 800) - 80))
            Divider()
            footer
        }
        .frame(width: Self.width)
        .font(.callout)
        .monospacedDigit()
        .onPreferenceChange(ContentHeight.self) { contentHeight = $0 }
    }

    // MARK: usage

    @ViewBuilder private var usage: some View {
        if let summary = model.summary {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(Formatters.dayStart().map { "Today, since \($0)" } ?? "Today")
                            .foregroundStyle(.secondary)
                            .help("The day starts at 00:00 UTC, the same moment for everyone on the leaderboard.")
                        Spacer()
                        refreshButton
                    }
                    HStack(alignment: .firstTextBaseline) {
                        Text(Formatters.compactTokens(summary.today.totalTokens))
                            .font(.system(size: 34, weight: .semibold, design: .rounded))
                            .help("\(summary.today.totalTokens.formatted()) tokens")
                        Text("tokens").foregroundStyle(.secondary)
                        Spacer()
                        Text(Formatters.usd(summary.today.costUSD)).font(.title3)
                            .help("What these tokens cost at API list prices. Not a bill.")
                    }
                }
                if let problem {
                    Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                }
                UsageChart(days: summary.days)
            }
        } else if model.collectionFailed {
            HStack {
                Text("Your usage can’t be read right now.")
                Spacer()
                Button("Try again") { model.refresh() }
            }
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Reading your usage…").foregroundStyle(.secondary)
            }
        }
    }

    private var problem: String? {
        if model.collectionFailed { return "Showing the last known usage" }
        return model.summary?.partial == true && !model.collecting ? "Some usage couldn’t be read" : nil
    }

    private var refreshButton: some View {
        Button { model.refresh() } label: {
            if model.collecting {
                ProgressView().controlSize(.mini).frame(width: 16, height: 16)
            } else {
                Image(systemName: "arrow.clockwise").frame(width: 16, height: 16)
            }
        }
        .buttonStyle(.plain).foregroundStyle(.secondary).disabled(model.collecting)
        .keyboardShortcut("r")
        .help(model.updatedAt.map { "Updated \($0.formatted(date: .omitted, time: .shortened))" } ?? "Refresh")
        .accessibilityLabel("Refresh")
    }

    // MARK: tools

    private var tools: [ToolBreakdown] { model.summary?.byToolToday ?? [] }

    private var toolsSection: some View {
        // Hiding a single row would save nothing.
        let collapsed = !showAllTools && tools.count > 6
        return section("Tools today") {
            ForEach(collapsed ? Array(tools.prefix(5)) : tools) { row in
                line(ProviderMark(id: row.tool), toolName(row.tool)) {
                    Text(Formatters.usd(row.costUSD)).foregroundStyle(.secondary)
                    Text(Formatters.compactTokens(row.tokens)).frame(minWidth: 58, alignment: .trailing)
                }
                .help("\(row.tokens.formatted()) tokens")
            }
            if collapsed {
                Button { showAllTools = true } label: {
                    line(Image(systemName: "ellipsis"), "\(tools.count - 5) more") {
                        Text(Formatters.compactTokens(tools.dropFirst(5).reduce(0) { $0 + $1.tokens }))
                    }
                }
                .buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }
    }

    // MARK: limits

    private var showsLimits: Bool { !model.limits.isEmpty || model.claudeProblem != nil || offersClaudeLimits }

    private var offersClaudeLimits: Bool {
        !settings.claudeLimitsEnabled && tools.contains { $0.tool == "claude" }
    }

    private var limitsSection: some View {
        section("Limits used") {
            ForEach(model.limits) { limit in
                line(ProviderMark(id: limit.tool), limit.name) {
                    if let reset = limit.reset {
                        TimelineView(.everyMinute) { context in
                            Text("resets in \(Formatters.countdown(to: reset, from: context.date))")
                                .foregroundStyle(.secondary).lineLimit(1)
                        }
                        .help("Resets \(reset.formatted(date: .abbreviated, time: .shortened))")
                    }
                    LimitBar(percent: limit.percent)
                    Text(Formatters.percent(limit.percent) ?? "").frame(width: 38, alignment: .trailing)
                }
            }
            if let problem = model.claudeProblem {
                line(ProviderMark(id: "claude"), problem) {}.foregroundStyle(.secondary)
            }
            if offersClaudeLimits {
                Button(action: openSettings) {
                    line(ProviderMark(id: "claude"), "Show Claude limits…") {}
                }
                .buttonStyle(.plain).foregroundStyle(.orange)
            }
        }
    }

    // MARK: leaderboard

    private var leaderboardSection: some View {
        section("Leaderboard today") {
            if let problem = model.syncProblem {
                HStack {
                    Text(problem).foregroundStyle(.orange)
                    Spacer()
                    Button("Try again") { Task { await model.syncNow() } }.disabled(model.syncing)
                }
            }
            if model.signInExpired {
                offer("Your sign-in expired", "Sign in again…")
            } else if model.account == .none {
                offer("See how your usage ranks", "Join…")
            } else if !settings.syncEnabled {
                offer("Your usage isn’t shared", "Turn on…")
            } else if let standing = model.account.standing {
                if standing.rank == nil { Text("You’re not on today’s board yet.").foregroundStyle(.secondary) }
                ForEach(standing.rows) { row in
                    let me = row.id == standing.handle.lowercased()
                    HStack {
                        Text("#\(row.rank)").frame(minWidth: 34, alignment: .leading)
                        Text(me ? "You" : "@\(row.handle)").lineLimit(1)
                        Spacer()
                        Text(Formatters.compactTokens(row.todayTokens))
                    }
                    .foregroundStyle(me ? Color.orange : .secondary).fontWeight(me ? .semibold : .regular)
                }
            } else {
                Text(model.leaderboardOffline ? "The leaderboard can’t be reached right now." : "Getting your rank…")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func offer(_ text: String, _ action: String) -> some View {
        HStack {
            Text(text).foregroundStyle(.secondary)
            Spacer()
            Button(action, action: openSettings)
        }
    }

    // MARK: footer

    private var footer: some View {
        HStack(spacing: 16) {
            Button("Settings…", action: openSettings).keyboardShortcut(",")
            Button("Website") {
                if let url = model.account.handle.flatMap(WbmClient.profileURL) ?? URL(string: WbmClient.web) {
                    NSWorkspace.shared.open(url)
                }
            }
            Spacer()
            Button("Quit") { NSApp.terminate(nil) }.keyboardShortcut("q")
        }
        .buttonStyle(.plain).foregroundStyle(.secondary)
        .padding(.horizontal, 16).padding(.vertical, 10)
    }

    // MARK: layout

    private func section(_ title: String, @ViewBuilder _ rows: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
            rows()
        }
    }

    private func line(_ icon: some View, _ name: String, @ViewBuilder _ values: () -> some View) -> some View {
        HStack(spacing: 8) {
            icon.frame(width: 14)
            Text(name).lineLimit(2)
            Spacer(minLength: 8)
            values()
        }
        .contentShape(Rectangle())
    }
}

private struct ContentHeight: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct LimitBar: View {
    let percent: Double

    var body: some View {
        let color: Color = switch LimitLevel(percent: percent) {
        case .normal: .primary.opacity(0.75)
        case .high: .orange
        case .critical: .red
        }
        Capsule().fill(.quaternary).frame(width: 44, height: 4)
            .overlay(alignment: .leading) {
                Capsule().fill(color).frame(width: 44 * min(max(percent, 0), 100) / 100)
            }
            .accessibilityHidden(true)
    }
}

/// One bar per day. The line above is their total, or the day under the pointer.
private struct UsageChart: View {
    let days: [DayPoint]
    @State private var hovered: String?

    var body: some View {
        let peak = max(days.map(\.tokens).max() ?? 0, 1)
        let day = days.first { $0.date == hovered }
        VStack(spacing: 8) {
            HStack {
                Text(day.map { $0.date == days.last?.date ? "Today" : Formatters.dayLabel($0.date) } ?? "Last \(days.count) days")
                    .foregroundStyle(.secondary)
                Spacer()
                Text(Formatters.usd(day?.costUSD ?? days.reduce(0) { $0 + $1.costUSD })).foregroundStyle(.secondary)
                Text(Formatters.compactTokens(day?.tokens ?? days.reduce(0) { $0 + $1.tokens })).frame(minWidth: 58, alignment: .trailing)
            }
            HStack(alignment: .bottom, spacing: 0) {
                ForEach(days, id: \.date) { day in
                    RoundedRectangle(cornerRadius: 2)
                        .fill(.orange.opacity(day.date == (hovered ?? days.last?.date) ? 1 : 0.45))
                        .frame(height: max(2, 48 * CGFloat(day.tokens) / CGFloat(peak)))
                        .padding(.horizontal, 2)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                        .contentShape(Rectangle())
                        .onHover { inside in
                            if inside { hovered = day.date } else if hovered == day.date { hovered = nil }
                        }
                        .accessibilityElement()
                        .accessibilityLabel("\(Formatters.dayLabel(day.date)), \(day.tokens.formatted()) tokens")
                }
            }
            .frame(height: 48)
        }
    }
}

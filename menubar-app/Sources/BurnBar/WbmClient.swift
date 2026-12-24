import BurnBarCore
import Foundation

/// The whoburnedmore account on this Mac, shared with the CLI.
enum Account: Equatable {
    case none
    /// Signed in, and the standing isn't known: sharing is off or still loading.
    case signedIn(handle: String)
    case ranked(Standing)

    var handle: String? {
        switch self {
        case .none: return nil
        case .signedIn(let handle): return handle
        case .ranked(let standing): return standing.handle
        }
    }

    var standing: Standing? {
        if case .ranked(let standing) = self { return standing }
        return nil
    }
}

/// Reads the leaderboard.
@MainActor
final class WbmClient {
    static let userAgent = "burnbar/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev")"
    static let web = ProcessInfo.processInfo.environment["WHOBURNEDMORE_WEB"] ?? "https://whoburnedmore.com"

    static func apiBase() -> String? {
        TrustedWebURL.apiOrigin(environment: ProcessInfo.processInfo.environment)
    }

    static func profileURL(_ handle: String) -> URL? { URL(string: "\(web)/u/\(handle)") }

    /// The handle in the CLI's config file.
    static func storedAccount() -> Account {
        guard let data = try? Data(contentsOf: AuthConfigStore.configFileURL()),
              let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let handle = config["handle"] as? String, !handle.isEmpty else { return .none }
        return .signedIn(handle: handle)
    }

    /// nil when the site can't be reached.
    func fetch() async -> Account? {
        guard let handle = Self.storedAccount().handle else { return Account.none }
        guard let api = Self.apiBase() else { return nil }
        async let profile = get("\(api)/v1/users/\(handle)")
        async let board = get("\(api)/v1/leaderboard?period=today&by=tokens")
        guard let profileData = await profile,
              let standing = Standing(handle: handle, profile: profileData, board: await board.flatMap(Leaderboard.decode))
        else { return nil }
        return .ranked(standing)
    }

    private func get(_ url: String) async -> Data? {
        guard let url = URL(string: url) else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        guard let (data, http) = try? await BoundedHTTP.data(for: request, maxBytes: 2 * 1024 * 1024),
              http.statusCode == 200 else { return nil }
        return data
    }
}

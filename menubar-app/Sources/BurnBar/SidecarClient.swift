import BurnBarCore
import Foundation
import os

/// Owns the burnbar-sidecar child process: spawn `watch`, stream NDJSON events,
/// restart with backoff if it dies. All callbacks hop to the main actor.
@MainActor
final class SidecarClient {
    private let log = Logger(subsystem: "com.whoburnedmore.burnbar", category: "sidecar")
    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var restartDelay: TimeInterval = 1
    private var restartTask: Task<Void, Never>?
    private var stopped = false
    private var pendingSyncs: [String: CheckedContinuation<SyncOutcome?, Never>] = [:]
    var onEvent: ((SidecarEvent) -> Void)?

    struct SyncOutcome {
        let code: Int
        /// The `error` field of the result, e.g. "unauthorized".
        let error: String?

        init(code: Int, output: String) {
            struct Failure: Decodable { let error: String? }
            self.code = code
            error = (try? JSONDecoder().decode(Failure.self, from: Data(output.utf8)))?.error
        }
    }

    /// A bundled helper, or the binary a developer points `override` at.
    private static func helper(_ name: String, override: String) -> URL? {
        if let path = ProcessInfo.processInfo.environment[override], !path.isEmpty { return URL(fileURLWithPath: path) }
        guard let url = Bundle.main.resourceURL?.appendingPathComponent(name),
              FileManager.default.isExecutableFile(atPath: url.path) else { return nil }
        return url
    }

    func start() {
        guard stopped || (process == nil && restartTask == nil) else { return }
        stopped = false
        launch()
    }

    func stop() {
        stopped = true
        restartTask?.cancel()
        restartTask = nil
        try? stdinPipe?.fileHandleForWriting.write(contentsOf: Data("{\"cmd\":\"quit\"}\n".utf8))
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil // tear down the dispatch source
        process?.terminate()
        process = nil
        stdinPipe = nil
        stdoutPipe = nil
        failPendingSyncs()
    }

    /// Ask the sidecar to upload. `full` rereads every tool first; otherwise it
    /// sends what it read moments ago. nil when it isn't running or exits first.
    func requestSync(full: Bool, timeout: Duration = .seconds(150)) async -> SyncOutcome? {
        guard process != nil, let stdin = stdinPipe else { return nil }
        let id = UUID().uuidString
        let command: [String: Any] = ["cmd": "sync", "id": id, "full": full]
        guard let data = try? JSONSerialization.data(withJSONObject: command) else { return nil }
        let timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self?.pendingSyncs.removeValue(forKey: id)?
                .resume(returning: SyncOutcome(code: 1, output: #"{"error":"timeout"}"#))
        }
        defer { timeoutTask.cancel() }
        return await withCheckedContinuation { continuation in
            pendingSyncs[id] = continuation
            do {
                try stdin.fileHandleForWriting.write(contentsOf: data + Data("\n".utf8))
            } catch {
                pendingSyncs.removeValue(forKey: id)?.resume(returning: nil)
            }
        }
    }

    /// Sync was turned off: stop queued or collecting syncs before they upload.
    func cancelSyncs() {
        try? stdinPipe?.fileHandleForWriting.write(contentsOf: Data("{\"cmd\":\"cancelSync\"}\n".utf8))
    }

    private func failPendingSyncs() {
        let waiting = pendingSyncs
        pendingSyncs.removeAll()
        for continuation in waiting.values { continuation.resume(returning: nil) }
    }

    func requestRefresh() {
        if process == nil {
            restartTask?.cancel()
            restartTask = nil
            launch()
            return
        }
        try? stdinPipe?.fileHandleForWriting.write(contentsOf: Data("{\"cmd\":\"refresh\"}\n".utf8))
    }

    private func launch() {
        guard !stopped, process == nil else { return }
        guard let bin = Self.helper("burnbar-sidecar", override: "BURNBAR_SIDECAR") else {
            log.error("sidecar binary missing")
            scheduleRestart()
            return
        }
        let p = Process()
        p.executableURL = bin
        p.arguments = ["watch"]
        var env = ProcessInfo.processInfo.environment
        for (name, key) in [("ccusage", "BURNBAR_CCUSAGE"), ("tokscale", "BURNBAR_TOKSCALE")] {
            if let url = Self.helper(name, override: key) { env[key] = url.path }
        }
        p.environment = env

        let stdout = Pipe()
        let stdin = Pipe()
        p.standardOutput = stdout
        p.standardInput = stdin
        p.standardError = FileHandle.nullDevice
        // Collection is background work: keep it off the performance cores and
        // out of the way of the apps the user is actively using. Parser
        // children inherit this.
        p.qualityOfService = .utility

        let framer = OSAllocatedUnfairLock(initialState: BoundedNDJSONFramer())
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            // EOF: without clearing the handler, the dispatch source keeps
            // firing with empty reads until termination is processed.
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            do {
                let lines = try framer.withLock { state in
                    try state.append(chunk)
                }
                for line in lines {
                    guard let event = SidecarEvent.parse(line: line) else { continue }
                    Task { @MainActor [weak self, weak p] in
                        guard let self, let p, self.process === p, !self.stopped else { return }
                        switch event {
                        case .syncResult(let id, let code, let output):
                            self.pendingSyncs.removeValue(forKey: id)?
                                .resume(returning: SyncOutcome(code: code, output: output))
                            return
                        case .snapshot:
                            // Reset backoff only once the sidecar proved useful;
                            // one that crashes right after hello must not respawn
                            // every second forever.
                            self.restartDelay = 1
                        default:
                            break
                        }
                        self.onEvent?(event)
                    }
                }
            } catch {
                Task { @MainActor [weak self, weak p] in
                    guard let self, let p, self.process === p else { return }
                    self.log.error("sidecar protocol frame exceeded 1 MiB — restarting")
                    stdout.fileHandleForReading.readabilityHandler = nil
                    p.terminate()
                }
            }
        }
        p.terminationHandler = { [weak self] finished in
            Task { @MainActor [weak self] in
                guard let self, self.process === finished else { return }
                self.stdoutPipe?.fileHandleForReading.readabilityHandler = nil
                self.process = nil
                self.stdinPipe = nil
                self.stdoutPipe = nil
                self.failPendingSyncs()
                self.scheduleRestart()
            }
        }

        do {
            try p.run()
            process = p
            stdinPipe = stdin
            stdoutPipe = stdout
            log.info("sidecar started pid \(p.processIdentifier)")
        } catch {
            stdout.fileHandleForReading.readabilityHandler = nil
            log.error("sidecar spawn failed: \(error.localizedDescription)")
            scheduleRestart()
        }
    }

    private func scheduleRestart() {
        guard !stopped, restartTask == nil else { return }
        onEvent?(.status(collecting: false, lastFullCollectAt: nil, error: "Collector unavailable"))
        log.warning("sidecar exited — restarting in \(self.restartDelay, format: .fixed(precision: 0))s")
        let delay = restartDelay
        restartDelay = min(delay * 2, 60)
        restartTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) }
            catch { return }
            guard let self, !self.stopped else { return }
            self.restartTask = nil
            self.launch()
        }
    }
}

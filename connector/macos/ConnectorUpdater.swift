import CryptoKit
import Darwin
import Foundation
import OSLog
import Security

struct ConnectorRelease: Decodable, Equatable, Sendable {
    struct Asset: Decodable, Equatable, Sendable {
        let name: String
        let url: URL
        let size: Int

        enum CodingKeys: String, CodingKey {
            case name, size
            case url = "browser_download_url"
        }
    }

    let tagName: String
    let htmlUrl: URL
    let assets: [Asset]
    let draft: Bool
    let prerelease: Bool

    enum CodingKeys: String, CodingKey {
        case assets, draft, prerelease
        case tagName = "tag_name"
        case htmlUrl = "html_url"
    }
}

enum ConnectorUpdateError: Error {
    case invalidRelease, invalidDownload, invalidSignature, invalidInstallation
    case commandFailed(code: Int32)
    case systemCallFailed(errno: Int32)
}

enum ConnectorUpdateStage: String, Sendable {
    case release, temporaryDirectory, checksumDownload, imageDownload, checksum
    case installLocation, mount, signature, gatekeeper, version, staging, unmount
    case restartHelper, waitForExit, replaceApp, replaceAppPermission, reopenApp, restoreApp

    func failureMessage(installDirectory: URL = Bundle.main.bundleURL.deletingLastPathComponent()) -> String {
        switch self {
        case .release: return "This release does not contain a supported Mac update."
        case .temporaryDirectory: return "Could not create a temporary folder for the update."
        case .checksumDownload: return "Could not download the update checksum."
        case .imageDownload: return "Could not download the update disk image."
        case .checksum: return "The downloaded disk image did not match the release checksum."
        case .installLocation: return "Connector cannot update from this location. Install it in Applications or in your own Applications folder."
        case .mount: return "macOS could not open the update disk image."
        case .signature: return "The new app’s signature could not be verified."
        case .gatekeeper: return "macOS could not verify the new app with Gatekeeper."
        case .version: return "The app in the disk image does not match the newer release."
        case .staging: return "Could not copy the update into the installed app’s folder."
        case .unmount: return "macOS could not eject the update disk image."
        case .restartHelper: return "Could not start the process that restarts Connector."
        case .waitForExit: return "Connector did not quit in time to install the update."
        case .replaceApp: return "Could not replace the installed app."
        case .replaceAppPermission: return "macOS denied permission to replace Connector. Quit Connector, then open the update disk image in Finder and drag Connector to its current folder: \(installDirectory.path)."
        case .reopenApp: return "Could not reopen the new version. The previous app was restored."
        case .restoreApp: return "Could not restore the previous version. Reinstall Connector from the official release page."
        }
    }
}

struct ConnectorUpdateFailure: Error, Sendable {
    let stage: ConnectorUpdateStage

    init(_ stage: ConnectorUpdateStage, _ error: Error) {
        self.stage = stage
        let cause: String
        switch error as? ConnectorUpdateError {
        case .some(.commandFailed(let code)): cause = "command exit status \(code)"
        case .some(.systemCallFailed(let code)): cause = "errno \(code)"
        default:
            let nsError = error as NSError
            cause = "\(nsError.domain) code \(nsError.code)"
        }
        Logger(subsystem: "com.devinx.connector", category: "Update")
            .error("Install update failed at \(stage.rawValue, privacy: .public): \(cause, privacy: .public)")
    }
}

final class ConnectorUpdateRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(ConnectorUpdater.isAllowedDownload(request.url) ? request : nil)
    }
}

enum ConnectorUpdater {
    private struct GitHubErrorResponse: Decodable {
        let message: String
    }

    static let releaseAPI = URL(string: "https://api.github.com/repos/fenner888/Otterin/releases/latest")!
    static let helperArgument = "--apply-connector-update"
    static let failureArgument = "--connector-update-failed"
    private static let releasePath = "/fenner888/Otterin/releases/"
    private static let stagingPrefix = ".otterin-update-"
    private static let stagedAppName = "Otterin Connector.app"
    private static let downloadHosts = [
        "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
    ]

    static func stage<T>(_ stage: ConnectorUpdateStage, _ operation: () throws -> T) throws -> T {
        do { return try operation() }
        catch {
            if stage == .replaceApp,
                case .some(.systemCallFailed(let code)) = error as? ConnectorUpdateError,
                code == EACCES || code == EPERM {
                throw ConnectorUpdateFailure(.replaceAppPermission, error)
            }
            throw ConnectorUpdateFailure(stage, error)
        }
    }

    static func restartFailureMessage(_ arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: failureArgument) else { return nil }
        let next = arguments.index(after: index)
        return (next < arguments.endIndex ? ConnectorUpdateStage(rawValue: arguments[next]) : nil)?
            .failureMessage() ?? "Could not finish installing the update."
    }

    static func retryDate(for response: HTTPURLResponse, body: Data?, now: Date = Date()) -> Date? {
        let remaining = response.value(forHTTPHeaderField: "X-RateLimit-Remaining")
        let retryAfter = response.value(forHTTPHeaderField: "Retry-After")
        guard response.statusCode == 429 ||
            (response.statusCode == 403 && (remaining == "0" || retryAfter != nil || isRateLimitMessage(body)))
        else { return nil }

        var deadlines: [Date] = []
        if let retryAfter {
            if let seconds = Int(retryAfter), seconds >= 0 {
                deadlines.append(now.addingTimeInterval(TimeInterval(seconds)))
            } else {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.timeZone = TimeZone(secondsFromGMT: 0)
                formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
                if let date = formatter.date(from: retryAfter) { deadlines.append(date) }
            }
        }
        if remaining == "0" || (response.statusCode == 429 && remaining == nil),
            let reset = response.value(forHTTPHeaderField: "X-RateLimit-Reset"),
            let seconds = Int(reset) {
            deadlines.append(Date(timeIntervalSince1970: TimeInterval(seconds)))
        }
        return deadlines.filter { $0 > now }.max() ?? now.addingTimeInterval(60)
    }

    private static func isRateLimitMessage(_ body: Data?) -> Bool {
        guard let body, body.count <= 64_000,
            let error = try? JSONDecoder().decode(GitHubErrorResponse.self, from: body)
        else { return false }
        return error.message.range(of: "rate limit", options: .caseInsensitive) != nil
    }

    static func waitToRetry(at date: Date) async throws {
        while date > Date() {
            try await Task.sleep(for: .seconds(min(date.timeIntervalSinceNow, 86_400)))
        }
        try Task.checkCancellation()
    }

    static func versionParts(_ value: String) -> [Int]? {
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let values = parts.compactMap { part -> Int? in
            guard !part.isEmpty,
                part.utf8.allSatisfy({ (48...57).contains($0) }),
                let number = Int(part), String(number) == part
            else { return nil }
            return number
        }
        return values.count == 3 ? values : nil
    }

    static func isNewer(_ candidate: String, than current: String) -> Bool {
        guard let candidate = versionParts(candidate), let current = versionParts(current) else {
            return false
        }
        return current.lexicographicallyPrecedes(candidate)
    }

    static func releaseVersion(_ release: ConnectorRelease) -> String? {
        let version = String(release.tagName.dropFirst("connector-v".count))
        guard release.tagName.hasPrefix("connector-v"), versionParts(version) != nil,
            !release.draft, !release.prerelease,
            release.htmlUrl.absoluteString == "https://github.com\(releasePath)tag/\(release.tagName)"
        else { return nil }
        return version
    }

    static func assets(for release: ConnectorRelease) throws -> (dmg: ConnectorRelease.Asset, checksum: ConnectorRelease.Asset) {
        guard let version = releaseVersion(release) else { throw ConnectorUpdateError.invalidRelease }
        let name = "Otterin-Connector-\(version)-macos-arm64.dmg"
        let prefix = "https://github.com\(releasePath)download/\(release.tagName)/"
        func asset(named name: String, maximumSize: Int) throws -> ConnectorRelease.Asset {
            let matches = release.assets.filter { $0.name == name }
            guard matches.count == 1, let asset = matches.first,
                asset.url.absoluteString == prefix + name,
                (1...maximumSize).contains(asset.size)
            else { throw ConnectorUpdateError.invalidRelease }
            return asset
        }
        return (try asset(named: name, maximumSize: 250_000_000), try asset(named: name + ".sha256", maximumSize: 512))
    }

    static func isAllowedDownload(_ url: URL?) -> Bool {
        guard let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
            let host = components.host
        else { return false }
        return components.scheme == "https" && downloadHosts.contains(host) &&
            components.port == nil && components.user == nil && components.password == nil &&
            components.fragment == nil
    }

    static func download(_ asset: ConnectorRelease.Asset, into directory: URL, stage: ConnectorUpdateStage) async throws -> URL {
        do { return try await downloadAsset(asset, into: directory) }
        catch { throw ConnectorUpdateFailure(stage, error) }
    }

    private static func downloadAsset(_ asset: ConnectorRelease.Asset, into directory: URL) async throws -> URL {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForResource = 300
        let session = URLSession(configuration: configuration, delegate: ConnectorUpdateRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (temporary, response) = try await session.download(from: asset.url)
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard let response = response as? HTTPURLResponse, response.statusCode == 200,
            isAllowedDownload(response.url),
            try temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize == asset.size
        else { throw ConnectorUpdateError.invalidDownload }
        let destination = directory.appendingPathComponent(asset.name)
        try FileManager.default.moveItem(at: temporary, to: destination)
        return destination
    }

    static func verifyChecksum(of dmg: URL, sidecar: URL) throws {
        let manifest = try String(contentsOf: sidecar, encoding: .utf8)
        let fields = manifest.split(whereSeparator: \.isWhitespace)
        guard fields.count == 2, fields[1] == dmg.lastPathComponent, fields[0].utf8.count == 64,
            fields[0].utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { throw ConnectorUpdateError.invalidDownload }
        let handle = try FileHandle(forReadingFrom: dmg)
        defer { try? handle.close() }
        var hash = SHA256()
        while let block = try handle.read(upToCount: 1_048_576), !block.isEmpty {
            hash.update(data: block)
        }
        let actual = hash.finalize().map { String(format: "%02x", $0) }.joined()
        guard actual == fields[0] else { throw ConnectorUpdateError.invalidDownload }
    }

    static func privateDirectory(in parent: URL) throws -> URL {
        let directory = parent.appendingPathComponent(stagingPrefix + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return directory
    }

    private static func installedApp() throws -> URL {
        let app = Bundle.main.bundleURL.standardizedFileURL
        guard app.pathExtension == "app", app.path == app.resolvingSymlinksInPath().path,
            FileManager.default.isWritableFile(atPath: app.deletingLastPathComponent().path)
        else { throw ConnectorUpdateError.invalidInstallation }
        return app
    }

    private static func applicationVersion(_ app: URL) -> String? {
        Bundle(url: app)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    private static func signatureRequirement(for installed: URL) throws -> String {
        var code: SecStaticCode?
        var information: CFDictionary?
        guard SecStaticCodeCreateWithPath(installed as CFURL, [], &code) == errSecSuccess, let code,
            SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
            let values = information as? [String: Any],
            let team = values[kSecCodeInfoTeamIdentifier as String] as? String,
            team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil,
            let identifier = values[kSecCodeInfoIdentifier as String] as? String,
            identifier == Bundle.main.bundleIdentifier,
            identifier.range(of: "^[A-Za-z0-9.-]+$", options: .regularExpression) != nil
        else { throw ConnectorUpdateError.invalidSignature }
        return "anchor apple generic and identifier \"\(identifier)\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"\(team)\""
    }

    private static func verifyApp(_ candidate: URL, replacing installed: URL, expectedVersion: String) throws {
        try stage(.version) {
            guard let current = applicationVersion(installed), isNewer(expectedVersion, than: current)
            else { throw ConnectorUpdateError.invalidInstallation }
        }
        try stage(.signature) {
            guard candidate.path == candidate.resolvingSymlinksInPath().path else {
                throw ConnectorUpdateError.invalidSignature
            }
            let requirement = try signatureRequirement(for: installed)
            try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate.path])
            try run("/usr/bin/codesign", ["--verify", "--strict", "-R", "=\(requirement)", candidate.path])
            guard Bundle(url: candidate)?.bundleIdentifier == Bundle.main.bundleIdentifier else {
                throw ConnectorUpdateError.invalidSignature
            }
        }
        try stage(.gatekeeper) {
            try run("/usr/sbin/spctl", ["--assess", "--type", "execute", candidate.path])
        }
        try stage(.version) {
            guard applicationVersion(candidate) == expectedVersion
            else { throw ConnectorUpdateError.invalidInstallation }
        }
    }

    static func prepare(dmg: URL, checksum: URL, workspace: URL, version: String) throws -> URL {
        #if !arch(arm64)
        throw ConnectorUpdateFailure(.installLocation, ConnectorUpdateError.invalidInstallation)
        #else
        try stage(.checksum) { try verifyChecksum(of: dmg, sidecar: checksum) }
        let installed = try stage(.installLocation) { try installedApp() }
        let mount = workspace.appendingPathComponent("mounted", isDirectory: true)
        try stage(.mount) { try FileManager.default.createDirectory(at: mount, withIntermediateDirectories: false) }
        // Resolve /var and other macOS system aliases before checking for candidate symlinks.
        let resolvedMount = mount.resolvingSymlinksInPath()
        try stage(.mount) {
            try run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", resolvedMount.path, dmg.path])
        }
        var mounted = true
        defer {
            if mounted { try? run("/usr/bin/hdiutil", ["detach", resolvedMount.path]) }
        }
        let candidate = resolvedMount.appendingPathComponent(stagedAppName)
        try verifyApp(candidate, replacing: installed, expectedVersion: version)
        let staging = try stage(.staging) { try privateDirectory(in: installed.deletingLastPathComponent()) }
        do {
            let staged = staging.appendingPathComponent(stagedAppName)
            try stage(.staging) { try FileManager.default.copyItem(at: candidate, to: staged) }
            try verifyApp(staged, replacing: installed, expectedVersion: version)
            try stage(.unmount) { try run("/usr/bin/hdiutil", ["detach", resolvedMount.path]) }
            mounted = false
            return staging
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw error
        }
        #endif
    }

    static func launchHelper(staging: URL, version: String) throws {
        try stage(.restartHelper) {
            guard let executable = Bundle.main.executableURL else { throw ConnectorUpdateError.invalidInstallation }
            let process = makeProcess(executable, [helperArgument, String(getpid()), staging.lastPathComponent, version])
            try process.run()
        }
    }

    static func apply(arguments: [String]) {
        guard arguments.count == 3, let parent = Int32(arguments[0]), parent > 1,
            arguments[1].hasPrefix(stagingPrefix),
            UUID(uuidString: String(arguments[1].dropFirst(stagingPrefix.count))) != nil
        else { return }
        guard let installed = try? stage(.installLocation, { try installedApp() }) else { return }
        let staging = installed.deletingLastPathComponent().appendingPathComponent(arguments[1])
        guard staging.path == staging.resolvingSymlinksInPath().path else { return }
        let candidate = staging.appendingPathComponent(stagedAppName)
        for _ in 0..<300 {
            if kill(parent, 0) == -1 && errno == ESRCH { break }
            Thread.sleep(forTimeInterval: 0.1)
        }
        guard kill(parent, 0) == -1 && errno == ESRCH else {
            _ = ConnectorUpdateFailure(.waitForExit, ConnectorUpdateError.invalidInstallation)
            try? FileManager.default.removeItem(at: staging)
            return
        }
        var preserveBackup = false
        defer {
            if !preserveBackup { try? FileManager.default.removeItem(at: staging) }
        }
        do {
            try verifyApp(candidate, replacing: installed, expectedVersion: arguments[2])
            try stage(.replaceApp) { try swap(installed, candidate) }
            do {
                try stage(.reopenApp) { try run("/usr/bin/open", ["-n", "-a", installed.path]) }
            } catch {
                preserveBackup = true
                try stage(.restoreApp) { try swap(installed, candidate) }
                preserveBackup = false
                throw error
            }
        } catch {
            if !preserveBackup {
                let reason = (error as? ConnectorUpdateFailure)?.stage.rawValue ?? ""
                try? run("/usr/bin/open", ["-n", "-a", installed.path, "--args", failureArgument, reason])
            }
        }
    }

    private static func swap(_ first: URL, _ second: URL) throws {
        guard renameatx_np(AT_FDCWD, first.path, AT_FDCWD, second.path, UInt32(RENAME_SWAP)) == 0 else {
            throw ConnectorUpdateError.systemCallFailed(errno: errno)
        }
    }

    private static func makeProcess(_ executable: URL, _ arguments: [String]) -> Process {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        return process
    }

    private static func run(_ executable: String, _ arguments: [String]) throws {
        let process = makeProcess(URL(fileURLWithPath: executable), arguments)
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw ConnectorUpdateError.commandFailed(code: process.terminationStatus) }
    }
}

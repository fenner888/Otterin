import AppKit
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
    case personalCopy, otherCopyRunning, loginItem

    func failureMessage(installDirectory: URL = Bundle.main.bundleURL.deletingLastPathComponent()) -> String {
        switch self {
        case .release: return "This release does not contain a supported Mac update."
        case .temporaryDirectory: return "Could not create a temporary folder for the update."
        case .checksumDownload: return "Could not download the update checksum."
        case .imageDownload: return "Could not download the update disk image."
        case .checksum: return "The downloaded disk image did not match the release checksum."
        case .installLocation: return "Connector cannot update from this location. Check that your Applications folder is writable, or ask your Mac administrator for help."
        case .mount: return "macOS could not open the update disk image."
        case .signature: return "The new app’s signature could not be verified."
        case .gatekeeper: return "macOS could not verify the new app with Gatekeeper."
        case .version: return "The app in the disk image does not match the newer release."
        case .staging: return "Could not stage the update in the destination folder."
        case .unmount: return "macOS could not eject the update disk image."
        case .restartHelper: return "Could not start the process that restarts Connector."
        case .waitForExit: return "Connector did not quit in time to install the update."
        case .replaceApp: return "Could not replace the installed app."
        case .replaceAppPermission: return "macOS denied permission to replace Connector. Quit Connector, then open the update disk image in Finder and drag Connector to its current folder: \(installDirectory.path)."
        case .reopenApp: return "Could not reopen the updated Connector. Reopen Connector to try again."
        case .restoreApp: return "Could not restore the previous version. Reinstall Connector from the official release page."
        case .personalCopy: return "Connector could not use the copy in your Applications folder. It was not removed. Check that copy in Finder and try again."
        case .otherCopyRunning: return "Quit the other running copy of Otterin Connector, then try again."
        case .loginItem: return "Could not move the launch-at-login setting. Check Login Items in System Settings and try again."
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
    enum InstallLocation: String, Sendable {
        case inPlace, personal, unavailable
    }

    struct PreparedInstall: Sendable {
        let directory: URL
        let lock: FileHandle
    }

    private struct GitHubErrorResponse: Decodable {
        let message: String
    }

    static let releaseAPI = URL(string: "https://api.github.com/repos/fenner888/Otterin/releases/latest")!
    static let helperArgument = "--apply-connector-update"
    static let failureArgument = "--connector-update-failed"
    private static let releasePath = "/fenner888/Otterin/releases/"
    private static let stagingPrefix = ".otterin-update-"
    private static let transactionPrefix = ".otterin-update-stage-"
    private static let lockName = "lock"
    private static let keepBackupName = "keep-backup"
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
        let isPersonal = arguments.dropFirst(next).dropFirst().first == InstallLocation.personal.rawValue
        let folder = isPersonal ? personalDirectory : Bundle.main.bundleURL.deletingLastPathComponent()
        return (next < arguments.endIndex ? ConnectorUpdateStage(rawValue: arguments[next]) : nil)?
            .failureMessage(installDirectory: folder) ?? "Could not finish installing the update."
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

    static var personalDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath()
            .appendingPathComponent("Applications", isDirectory: true)
    }

    static var personalApp: URL {
        personalDirectory.appendingPathComponent(stagedAppName, isDirectory: true)
    }

    static func canRegisterPersonalLoginItem(from app: URL, target: URL = personalApp) -> Bool {
        app.standardizedFileURL.path == target.path
    }

    static func preflight(
        source: URL = Bundle.main.bundleURL.standardizedFileURL,
        sharedDirectory: URL = URL(fileURLWithPath: "/Applications", isDirectory: true),
        accountDirectory: URL = personalDirectory
    ) -> InstallLocation {
        guard isAppDirectory(source) else { return .unavailable }
        let parent = source.deletingLastPathComponent()
        if canReplace(source) { return .inPlace }
        guard parent.path == sharedDirectory.path,
            directoryEntryExists(accountDirectory)
                ? isWritableDirectory(accountDirectory)
                : isWritableDirectory(accountDirectory.deletingLastPathComponent())
        else { return .unavailable }
        return .personal
    }

    private static func fileStatus(_ url: URL) -> stat? {
        var info = stat()
        return lstat(url.path, &info) == 0 ? info : nil
    }

    private static func directoryEntryExists(_ url: URL) -> Bool {
        url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return true }
            var info = stat()
            return lstat(path, &info) == 0 || errno != ENOENT
        }
    }

    private static func isDirectory(_ url: URL) -> Bool {
        guard let info = fileStatus(url) else { return false }
        return (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFDIR) && url.path == url.resolvingSymlinksInPath().path
    }

    private static func isWritableDirectory(_ url: URL) -> Bool {
        isDirectory(url) && access(url.path, W_OK | X_OK) == 0
    }

    private static func isAppDirectory(_ url: URL) -> Bool {
        url.pathExtension == "app" && isDirectory(url)
    }

    private static func canReplace(_ url: URL) -> Bool {
        let parent = url.deletingLastPathComponent()
        guard isWritableDirectory(url), isWritableDirectory(parent),
            access(url.path, _DELETE_OK) == 0,
            let entry = fileStatus(url), let folder = fileStatus(parent),
            entry.st_dev == folder.st_dev
        else { return false }
        let fixedFlags = UInt32(UF_IMMUTABLE | SF_IMMUTABLE | UF_APPEND | SF_APPEND)
        return (entry.st_flags & fixedFlags) == 0 && (folder.st_flags & fixedFlags) == 0
            && ((folder.st_mode & 0o1000) == 0 || folder.st_uid == getuid() || entry.st_uid == getuid())
    }

    private static func destination(for location: InstallLocation, source: URL, createDirectory: Bool = false) throws -> URL {
        switch location {
        case .inPlace:
            guard preflight(source: source) == .inPlace else { throw ConnectorUpdateError.invalidInstallation }
            return source
        case .personal:
            guard isAppDirectory(source), source.deletingLastPathComponent().path == "/Applications" else {
                throw ConnectorUpdateError.invalidInstallation
            }
            if createDirectory, !directoryEntryExists(personalDirectory) {
                do {
                    try FileManager.default.createDirectory(at: personalDirectory, withIntermediateDirectories: false)
                } catch {
                    guard isWritableDirectory(personalDirectory) else { throw error }
                }
            }
            guard isWritableDirectory(personalDirectory) else { throw ConnectorUpdateError.invalidInstallation }
            return personalApp
        case .unavailable:
            throw ConnectorUpdateError.invalidInstallation
        }
    }

    private static func applicationVersion(_ app: URL) -> String? {
        Bundle(url: app)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    static func isCurrentUserProcess(_ pid: pid_t) -> Bool {
        var query: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        let count = UInt32(query.count)
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.size
        return sysctl(&query, count, &info, &size, nil, 0) == 0
            && size != 0 && info.kp_eproc.e_ucred.cr_uid == geteuid()
    }

    static func prefersLaunch(_ candidate: String, personal: Bool, over current: String, currentPersonal: Bool) -> Bool {
        guard versionParts(candidate) != nil, versionParts(current) != nil else { return false }
        return isNewer(candidate, than: current) || (candidate == current && personal && !currentPersonal)
    }

    static func isVolumeLaunch(
        _ url: URL,
        isReadOnlyVolume: (URL) -> Bool = {
            (try? $0.resourceValues(forKeys: [.volumeIsReadOnlyKey]).volumeIsReadOnly) == true
        }
    ) -> Bool {
        let app = url.standardizedFileURL
        if app.path.hasPrefix("/Volumes/") { return isReadOnlyVolume(app) }
        let volume = app.deletingLastPathComponent()
        let container = volume.deletingLastPathComponent()
        return volume.lastPathComponent == "d" && UUID(uuidString: container.lastPathComponent) != nil
            && container.deletingLastPathComponent().lastPathComponent == "AppTranslocation"
    }

    static func shouldOpenPersonalCopy(_ personalVersion: String?, insteadOf installedVersion: String?) -> Bool {
        guard let personalVersion, versionParts(personalVersion) != nil else { return false }
        guard let installedVersion else { return true }
        return prefersLaunch(personalVersion, personal: true, over: installedVersion, currentPersonal: false)
    }

    static func verifiedLaunchVersion(_ candidate: URL, against source: URL) -> String? {
        guard isAppDirectory(candidate),
            let version = applicationVersion(candidate), versionParts(version) != nil,
            (try? verifyIdentity(candidate, against: source)) != nil
        else { return nil }
        return version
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

    private static func verifyIdentity(_ candidate: URL, against source: URL) throws {
        try stage(.signature) {
            guard isAppDirectory(candidate) else {
                throw ConnectorUpdateError.invalidSignature
            }
            let requirement = try signatureRequirement(for: source)
            try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate.path])
            try run("/usr/bin/codesign", ["--verify", "--strict", "-R", "=\(requirement)", candidate.path])
            guard Bundle(url: candidate)?.bundleIdentifier == Bundle.main.bundleIdentifier else {
                throw ConnectorUpdateError.invalidSignature
            }
        }
        try stage(.gatekeeper) {
            try run("/usr/sbin/spctl", ["--assess", "--type", "execute", candidate.path])
        }
    }

    private static func verifyApp(_ candidate: URL, replacing installed: URL, expectedVersion: String) throws {
        try stage(.version) {
            guard let current = applicationVersion(installed), isNewer(expectedVersion, than: current)
            else { throw ConnectorUpdateError.invalidInstallation }
        }
        try verifyIdentity(candidate, against: installed)
        try stage(.version) {
            guard applicationVersion(candidate) == expectedVersion
            else { throw ConnectorUpdateError.invalidInstallation }
        }
    }

    enum PersonalCopy: Equatable {
        case absent, replace, reuse
    }

    static func personalCopy(existingVersion: String?, entryExists: Bool, releaseVersion: String) throws -> PersonalCopy {
        guard entryExists else { return .absent }
        guard let existingVersion, versionParts(existingVersion) != nil, versionParts(releaseVersion) != nil else {
            throw ConnectorUpdateError.invalidInstallation
        }
        return isNewer(releaseVersion, than: existingVersion) ? .replace : .reuse
    }

    private static func inspectPersonalCopy(_ target: URL, source: URL, version: String) throws -> PersonalCopy {
        guard directoryEntryExists(target) else { return .absent }
        return try stage(.personalCopy) {
            guard isAppDirectory(target) else { throw ConnectorUpdateError.invalidInstallation }
            try verifyIdentity(target, against: source)
            let copy = try personalCopy(existingVersion: applicationVersion(target), entryExists: true, releaseVersion: version)
            if copy == .replace, !canReplace(target) { throw ConnectorUpdateError.invalidInstallation }
            return copy
        }
    }

    static func createTransaction(in parent: URL) throws -> PreparedInstall {
        let directory = parent.appendingPathComponent(transactionPrefix + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let descriptor = open(directory.appendingPathComponent(lockName).path, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0o600)
        let error: Int32
        if descriptor == -1 {
            error = errno
        } else if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
            return PreparedInstall(directory: directory, lock: FileHandle(fileDescriptor: descriptor, closeOnDealloc: true))
        } else {
            error = errno
            close(descriptor)
        }
        try? FileManager.default.removeItem(at: directory)
        throw ConnectorUpdateError.systemCallFailed(errno: error)
    }

    static func cleanInterruptedInstalls(in parent: URL) -> Bool {
        guard isWritableDirectory(parent),
            let names = try? FileManager.default.contentsOfDirectory(atPath: parent.path)
        else { return false }
        var interrupted = false
        for name in names where transactionNameIsValid(name) {
            let directory = parent.appendingPathComponent(name, isDirectory: true)
            guard let info = fileStatus(directory), info.st_uid == getuid(),
                (info.st_mode & 0o777) == 0o700, isDirectory(directory),
                !directoryEntryExists(directory.appendingPathComponent(keepBackupName))
            else { continue }
            let (descriptor, openError): (Int32, Int32) = directory.appendingPathComponent(lockName).withUnsafeFileSystemRepresentation { path in
                guard let path else { return (-1, EINVAL) }
                let descriptor = open(path, O_RDWR | O_NOFOLLOW | O_NONBLOCK)
                return (descriptor, descriptor == -1 ? errno : 0)
            }
            if descriptor == -1 {
                // A crash before the lock existed leaves only an empty directory.
                guard openError == ENOENT, let created = try? directory.resourceValues(forKeys: [.creationDateKey]).creationDate,
                    Date().timeIntervalSince(created) > 60 else { continue }
                if rmdir(directory.path) == 0 { interrupted = true }
                continue
            }
            var lockInfo = stat()
            if fstat(descriptor, &lockInfo) == 0, lockInfo.st_uid == getuid(),
                (lockInfo.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG), flock(descriptor, LOCK_EX | LOCK_NB) == 0,
                !directoryEntryExists(directory.appendingPathComponent(keepBackupName)) {
                do {
                    try FileManager.default.removeItem(at: directory)
                    interrupted = true
                } catch {}
            }
            close(descriptor)
        }
        return interrupted
    }

    static func prepareExistingPersonal(version: String) throws -> PreparedInstall? {
        guard directoryEntryExists(personalDirectory) else { return nil }
        let source = Bundle.main.bundleURL.standardizedFileURL
        let target = try stage(.installLocation) { try destination(for: .personal, source: source) }
        guard try inspectPersonalCopy(target, source: source, version: version) == .reuse else { return nil }
        return try stage(.staging) { try createTransaction(in: target.deletingLastPathComponent()) }
    }

    static func prepare(
        dmg: URL, checksum: URL, workspace: URL, version: String, location: InstallLocation
    ) throws -> PreparedInstall {
        #if !arch(arm64)
        throw ConnectorUpdateFailure(.installLocation, ConnectorUpdateError.invalidInstallation)
        #else
        try stage(.checksum) { try verifyChecksum(of: dmg, sidecar: checksum) }
        let installed = Bundle.main.bundleURL.standardizedFileURL
        let target = try stage(.installLocation) {
            try destination(for: location, source: installed, createDirectory: true)
        }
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
        let staging = try stage(.staging) { try createTransaction(in: target.deletingLastPathComponent()) }
        do {
            let staged = staging.directory.appendingPathComponent(stagedAppName)
            try stage(.staging) { try FileManager.default.copyItem(at: candidate, to: staged) }
            try verifyApp(staged, replacing: installed, expectedVersion: version)
            try stage(.unmount) { try run("/usr/bin/hdiutil", ["detach", resolvedMount.path]) }
            mounted = false
            return staging
        } catch {
            try? FileManager.default.removeItem(at: staging.directory)
            throw error
        }
        #endif
    }

    static func launchHelper(staging: PreparedInstall, version: String, location: InstallLocation) throws {
        try stage(.restartHelper) {
            guard let executable = Bundle.main.executableURL else { throw ConnectorUpdateError.invalidInstallation }
            let process = makeProcess(executable, [
                helperArgument, String(getpid()), staging.directory.lastPathComponent, version, location.rawValue,
            ])
            // Keep the same flock across the parent-to-helper handoff.
            process.standardInput = staging.lock
            try process.run()
        }
    }

    private static func transactionNameIsValid(_ name: String) -> Bool {
        name.hasPrefix(transactionPrefix) && UUID(uuidString: String(name.dropFirst(transactionPrefix.count))) != nil
    }

    private static func reopen(_ app: URL, arguments: [String] = []) throws {
        try run("/usr/bin/open", ["-n", "-a", app.path] + (arguments.isEmpty ? [] : ["--args"] + arguments))
    }

    @MainActor
    static func apply(arguments: [String], migrateLoginItem: () throws -> Void, restoreLoginItem: () -> Void) {
        guard arguments.count == 4, let parent = Int32(arguments[0]), parent > 1,
            transactionNameIsValid(arguments[1]), versionParts(arguments[2]) != nil,
            let location = InstallLocation(rawValue: arguments[3]), location != .unavailable
        else { return }
        let installed = Bundle.main.bundleURL.standardizedFileURL
        let folder = (location == .personal ? personalApp : installed).deletingLastPathComponent()
        let staging = folder.appendingPathComponent(arguments[1])
        var inheritedLock = stat()
        guard isDirectory(staging), let lock = fileStatus(staging.appendingPathComponent(lockName)),
            lock.st_uid == getuid(), (lock.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG),
            fstat(STDIN_FILENO, &inheritedLock) == 0, inheritedLock.st_ino == lock.st_ino,
            inheritedLock.st_dev == lock.st_dev, flock(STDIN_FILENO, LOCK_EX | LOCK_NB) == 0
        else { return }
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
            let version = arguments[2]
            let target = try stage(.installLocation) { try destination(for: location, source: installed) }
            try stage(.version) {
                guard let current = applicationVersion(installed), isNewer(version, than: current)
                else { throw ConnectorUpdateError.invalidInstallation }
            }
            if let identifier = Bundle.main.bundleIdentifier,
                NSRunningApplication.runningApplications(withBundleIdentifier: identifier).contains(where: {
                    $0.processIdentifier != getpid() && !$0.isTerminated && isCurrentUserProcess($0.processIdentifier)
                }) {
                throw ConnectorUpdateFailure(.otherCopyRunning, ConnectorUpdateError.invalidInstallation)
            }
            let copy = location == .personal ? try inspectPersonalCopy(target, source: installed, version: version) : .replace
            if copy != .reuse {
                try verifyApp(candidate, replacing: installed, expectedVersion: version)
                try stage(.replaceApp) {
                    if copy == .replace { try swap(target, candidate) }
                    else { try rename(candidate, to: target, flags: UInt32(RENAME_EXCL)) }
                }
            }
            do {
                if location == .personal { try stage(.loginItem, migrateLoginItem) }
                try stage(.reopenApp) { try reopen(target) }
            } catch {
                if location == .personal { restoreLoginItem() }
                if copy == .replace {
                    preserveBackup = true
                    try? Data().write(to: staging.appendingPathComponent(keepBackupName))
                    try stage(.restoreApp) { try swap(target, candidate) }
                    preserveBackup = false
                } else if copy == .absent {
                    try stage(.restoreApp) { try rename(target, to: candidate, flags: UInt32(RENAME_EXCL)) }
                }
                throw error
            }
        } catch {
            let reason = (error as? ConnectorUpdateFailure)?.stage.rawValue ?? ""
            try? reopen(installed, arguments: [failureArgument, reason, location.rawValue])
        }
    }

    private static func swap(_ first: URL, _ second: URL) throws {
        try rename(first, to: second, flags: UInt32(RENAME_SWAP))
    }

    private static func rename(_ first: URL, to second: URL, flags: UInt32) throws {
        guard renameatx_np(AT_FDCWD, first.path, AT_FDCWD, second.path, flags) == 0 else {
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

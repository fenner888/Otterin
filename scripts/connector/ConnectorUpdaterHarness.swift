import Foundation
import Darwin

@main
struct ConnectorUpdaterHarness {
    static func main() async throws {
        try await checkRateLimitRetry()
        checkInstallDiagnostics()
        try checkInstallLocations()
        checkLaunchPolicy()
        let tag = "connector-v0.1.19"
        let name = "Otterin-Connector-0.1.19-macos-arm64.dmg"
        let url = URL(string: "https://github.com/fenner888/Otterin/releases/tag/\(tag)")!
        let download = "https://github.com/fenner888/Otterin/releases/download/\(tag)/"
        let dmg = ConnectorRelease.Asset(name: name, url: URL(string: download + name)!, size: 123)
        let checksum = ConnectorRelease.Asset(
            name: name + ".sha256", url: URL(string: download + name + ".sha256")!, size: 107
        )
        let release = ConnectorRelease(tagName: tag, htmlUrl: url, assets: [dmg, checksum], draft: false, prerelease: false)
        let selected = try ConnectorUpdater.assets(for: release)
        precondition(selected.dmg == dmg && selected.checksum == checksum)
        precondition(ConnectorUpdater.isNewer("0.1.19", than: "0.1.18"))
        precondition(ConnectorUpdater.isNewer("0.12.0", than: "0.2.99"))
        for version in ["0.1.18", "0.1.17", "0.1.019", "0.1.+19", "0.1.19-beta"] {
            precondition(!ConnectorUpdater.isNewer(version, than: "0.1.18"))
        }
        let wrongUrl = ConnectorRelease.Asset(name: name, url: URL(string: "https://example.com/" + name)!, size: 123)
        for assets in [[dmg], [dmg, dmg, checksum], [wrongUrl, checksum]] {
            let invalid = ConnectorRelease(tagName: tag, htmlUrl: url, assets: assets, draft: false, prerelease: false)
            precondition((try? ConnectorUpdater.assets(for: invalid)) == nil)
        }
        let iPhoneRelease = ConnectorRelease(tagName: "ios-v0.1.19", htmlUrl: url, assets: [dmg, checksum], draft: false, prerelease: false)
        precondition(ConnectorUpdater.releaseVersion(iPhoneRelease) == nil)
        let prerelease = ConnectorRelease(tagName: tag, htmlUrl: url, assets: [dmg, checksum], draft: false, prerelease: true)
        precondition(ConnectorUpdater.releaseVersion(prerelease) == nil)
        for host in ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] {
            precondition(ConnectorUpdater.isAllowedDownload(URL(string: "https://\(host)/download?token=fixture")))
        }
        for url in [
            "http://github.com/download", "https://github.com.evil.test/download",
            "https://user@github.com/download", "https://github.com:444/download",
        ] {
            precondition(!ConnectorUpdater.isAllowedDownload(URL(string: url)))
        }

        let workspace = try ConnectorUpdater.privateDirectory(in: FileManager.default.temporaryDirectory)
        defer { try? FileManager.default.removeItem(at: workspace) }
        let image = workspace.appendingPathComponent(name)
        let sidecar = workspace.appendingPathComponent(checksum.name)
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        try Data("abc".utf8).write(to: image)
        try Data("\(digest)  \(name)\n".utf8).write(to: sidecar)
        try ConnectorUpdater.verifyChecksum(of: image, sidecar: sidecar)
        try Data("tampered".utf8).write(to: image)
        precondition((try? ConnectorUpdater.verifyChecksum(of: image, sidecar: sidecar)) == nil)
        print("PASS release selection, redirect policy, version comparison and SHA-256")
    }

    static func checkInstallLocations() throws {
        let files = FileManager.default
        let root = try ConnectorUpdater.privateDirectory(in: files.temporaryDirectory.resolvingSymlinksInPath())
        defer { try? files.removeItem(at: root) }
        let shared = root.appendingPathComponent("shared")
        let home = root.appendingPathComponent("home")
        let account = home.appendingPathComponent("Applications")
        let source = shared.appendingPathComponent("Otterin Connector.app")
        let personal = account.appendingPathComponent("Otterin Connector.app")
        try files.createDirectory(at: source, withIntermediateDirectories: true)
        try files.createDirectory(at: home, withIntermediateDirectories: false)
        func location() -> ConnectorUpdater.InstallLocation {
            ConnectorUpdater.preflight(source: source, sharedDirectory: shared, accountDirectory: account)
        }
        precondition(location() == .inPlace)
        if geteuid() != 0 {
            try checkSharedDeleteACL(source: source, shared: shared, account: account)
            precondition(chmod(shared.path, 0o555) == 0)
            defer { precondition(chmod(shared.path, 0o755) == 0) }
            precondition(location() == .personal)
            precondition(!files.fileExists(atPath: account.path))
            try files.createSymbolicLink(at: account, withDestinationURL: shared)
            precondition(location() == .unavailable)
            try files.removeItem(at: account)
            precondition(chmod(shared.path, 0o755) == 0)
            precondition(chmod(source.path, 0o555) == 0)
            defer { precondition(chmod(source.path, 0o755) == 0) }
            precondition(location() == .personal)
        }

        let copies: [(String?, Bool, ConnectorUpdater.PersonalCopy)] = [
            (nil, false, .absent), ("0.1.21", true, .replace),
            ("0.1.22", true, .reuse), ("0.1.23", true, .reuse),
        ]
        for (version, exists, expected) in copies {
            let decision = try ConnectorUpdater.personalCopy(existingVersion: version, entryExists: exists, releaseVersion: "0.1.22")
            precondition(decision == expected)
        }
        precondition((try? ConnectorUpdater.personalCopy(existingVersion: nil, entryExists: true, releaseVersion: "0.1.22")) == nil)
        precondition(!ConnectorUpdater.canRegisterPersonalLoginItem(from: source, target: personal))
        precondition(ConnectorUpdater.canRegisterPersonalLoginItem(from: personal, target: personal))

        try checkInterruptedInstallCleanup()
        print("PASS install preflight, personal copy policy, interruption cleanup and login-item target")
    }

    static func checkSharedDeleteACL(source: URL, shared: URL, account: URL) throws {
        func setACL(_ arguments: [String]) throws {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/chmod")
            process.arguments = arguments + [source.path]
            try process.run()
            process.waitUntilExit()
            precondition(process.terminationStatus == 0)
        }

        try setACL(["+a", "user:\(NSUserName()) deny delete"])
        defer { try? setACL(["-N"]) }
        precondition(access(shared.path, W_OK | X_OK) == 0 && access(source.path, W_OK | X_OK) == 0)
        precondition(ConnectorUpdater.preflight(source: source, sharedDirectory: shared, accountDirectory: account) == .personal)
    }

    static func checkInterruptedInstallCleanup() throws {
        let files = FileManager.default
        let alias = URL(fileURLWithPath: "/var/tmp", isDirectory: true)
        let physical = URL(fileURLWithPath: "/private/var/tmp", isDirectory: true)
        let root = try ConnectorUpdater.privateDirectory(in: alias.resolvingSymlinksInPath())
        defer { try? files.removeItem(at: root) }
        let transaction = try ConnectorUpdater.createTransaction(in: root)
        let stageName = transaction.directory.lastPathComponent
        for temp in [alias, physical] {
            let stage = temp.appendingPathComponent(root.lastPathComponent).appendingPathComponent(stageName)
            precondition(files.fileExists(atPath: stage.path), "Both macOS temporary path spellings must reach the stage")
        }
        let other = root.appendingPathComponent(".otterin-update-stage-" + UUID().uuidString)
        try files.createSymbolicLink(at: other, withDestinationURL: transaction.directory)
        do {
            let helper = Process()
            helper.executableURL = URL(fileURLWithPath: "/bin/sleep")
            helper.arguments = ["30"]
            helper.standardInput = transaction.lock
            try helper.run()
            defer {
                helper.terminate()
                helper.waitUntilExit()
            }
            try transaction.lock.close()
            precondition(!ConnectorUpdater.cleanInterruptedInstalls(in: root), "Cleanup removed a live transaction")
        }
        precondition(ConnectorUpdater.cleanInterruptedInstalls(in: root), "Cleanup did not remove an unlocked transaction")
        precondition(!files.fileExists(atPath: transaction.directory.path))
        let symlinkDestination = try files.destinationOfSymbolicLink(atPath: other.path)
        precondition(symlinkDestination == transaction.directory.path)
    }

    static func checkLaunchPolicy() {
        precondition(ConnectorUpdater.isCurrentUserProcess(getpid()))
        precondition(!ConnectorUpdater.isCurrentUserProcess(Int32.max))
        let installer = URL(fileURLWithPath: "/Volumes/Connector/Otterin Connector.app")
        let externalInstall = URL(fileURLWithPath: "/Volumes/Work SSD/Applications/Otterin Connector.app")
        precondition(ConnectorUpdater.isVolumeLaunch(installer, isReadOnlyVolume: { $0 == installer }))
        precondition(!ConnectorUpdater.isVolumeLaunch(externalInstall, isReadOnlyVolume: { $0 == installer }))
        precondition(ConnectorUpdater.isVolumeLaunch(URL(fileURLWithPath:
            "/private/var/folders/test/AppTranslocation/\(UUID().uuidString)/d/Otterin Connector.app")))
        precondition(!ConnectorUpdater.isVolumeLaunch(URL(fileURLWithPath: "/Applications/Otterin Connector.app")))
        precondition(ConnectorUpdater.shouldOpenPersonalCopy("0.1.22", insteadOf: "0.1.21"))
        precondition(ConnectorUpdater.shouldOpenPersonalCopy("0.1.22", insteadOf: "0.1.22"))
        precondition(ConnectorUpdater.shouldOpenPersonalCopy("0.1.22", insteadOf: nil))
        precondition(!ConnectorUpdater.shouldOpenPersonalCopy(nil, insteadOf: "0.1.21"))
        precondition(!ConnectorUpdater.shouldOpenPersonalCopy("0.1.21", insteadOf: "0.1.22"))
        precondition(!ConnectorUpdater.shouldOpenPersonalCopy("invalid", insteadOf: nil))
        precondition(!ConnectorUpdater.prefersLaunch("0.1.22", personal: false, over: "0.1.22", currentPersonal: true))
        print("PASS same-user launch, volume routing and personal-copy priority")
    }

    static func checkInstallDiagnostics() {
        func failingStage(_ code: Int32) -> ConnectorUpdateStage? {
            do {
                try ConnectorUpdater.stage(.replaceApp) {
                    throw ConnectorUpdateError.systemCallFailed(errno: code)
                }
                return nil
            } catch let failure as ConnectorUpdateFailure {
                return failure.stage
            } catch {
                return nil
            }
        }
        precondition(failingStage(EACCES) == .replaceAppPermission)
        precondition(failingStage(EPERM) == .replaceAppPermission)
        precondition(failingStage(EXDEV) == .replaceApp)
        let failureArgument = ConnectorUpdater.failureArgument
        precondition(ConnectorUpdater.restartFailureMessage(["Connector"]) == nil)
        precondition(ConnectorUpdater.restartFailureMessage(["Connector", failureArgument, "replaceAppPermission"]) ==
            ConnectorUpdateStage.replaceAppPermission.failureMessage())
        precondition(ConnectorUpdater.restartFailureMessage(["Connector", failureArgument, "unrecognized"]) ==
            "Could not finish installing the update.")
        let homeApplications = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
        let message = ConnectorUpdateStage.replaceAppPermission.failureMessage(installDirectory: homeApplications)
        precondition(message.hasSuffix("its current folder: \(homeApplications.path)."))
    }

    static func checkRateLimitRetry() async throws {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        func retryDate(_ status: Int, _ headers: [String: String] = [:], body: String? = nil) -> Date? {
            let response = HTTPURLResponse(
                url: ConnectorUpdater.releaseAPI, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers
            )!
            return ConnectorUpdater.retryDate(for: response, body: body.map { Data($0.utf8) }, now: now)
        }

        precondition(retryDate(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000300"]) ==
            now.addingTimeInterval(300))
        precondition(retryDate(403, ["Retry-After": "90", "x-ratelimit-remaining": "12", "x-ratelimit-reset": "1700000300"]) ==
            now.addingTimeInterval(90))
        precondition(retryDate(429, ["Retry-After": "Tue, 14 Nov 2023 22:15:00 GMT"]) ==
            now.addingTimeInterval(100))
        precondition(retryDate(429, ["Retry-After": "90", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000300"]) ==
            now.addingTimeInterval(300))
        precondition(retryDate(429) == now.addingTimeInterval(60))
        precondition(retryDate(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": "1699999999"]) ==
            now.addingTimeInterval(60))
        precondition(retryDate(403, ["x-ratelimit-remaining": "12"]) == nil)
        precondition(retryDate(503, ["Retry-After": "20"]) == nil)

        let secondaryLimit = #"{"message":"You have exceeded a secondary RATE LIMIT. Please wait a few minutes before you try again."}"#
        let quotaRemaining = ["x-ratelimit-remaining": "12", "x-ratelimit-reset": "1700000300"]
        precondition(retryDate(403, quotaRemaining, body: secondaryLimit) == now.addingTimeInterval(60))
        precondition(retryDate(403, ["Retry-After": "90"], body: secondaryLimit) == now.addingTimeInterval(90))
        precondition(retryDate(403, quotaRemaining, body: #"{"message":"Forbidden"}"#) == nil)

        let retryAt = Date().addingTimeInterval(0.05)
        try await ConnectorUpdater.waitToRetry(at: retryAt)
        precondition(Date() >= retryAt)
        print("PASS GitHub rate limits and delayed retry")
    }
}

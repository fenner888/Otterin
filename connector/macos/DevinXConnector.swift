import AppKit
import Combine
import CoreImage
import CoreImage.CIFilterBuiltins
import Darwin
import ServiceManagement
import SwiftUI

private let ipcVersion = 1
private let keychainService = "com.devinx.desktop-bridge"
private let keychainAccount = "bridge-state-v1"
private let sameBotRequests = "Two requests come from the same Bot; allow them one at a time"

@MainActor
private struct ConnectorLoginItemTransfer {
    private static let pendingKey = "ConnectorRegisterPersonalLoginItem"
    private let previouslyPending = UserDefaults.standard.bool(forKey: ConnectorLoginItemTransfer.pendingKey)
    private var removed = false

    private static func setPending(_ pending: Bool) {
        UserDefaults.standard.set(pending, forKey: pendingKey)
        _ = UserDefaults.standard.synchronize()
    }

    mutating func removeSharedRegistration() throws {
        let service = SMAppService.mainApp
        let previous = service.status
        guard previous == .enabled || previous == .requiresApproval else { return }
        if previous == .enabled { Self.setPending(true) }
        do {
            try service.unregister()
            removed = true
        } catch {
            Self.setPending(previouslyPending)
            throw error
        }
    }

    func restoreSharedRegistration() {
        guard removed else { return }
        Self.setPending(previouslyPending)
        do { try SMAppService.mainApp.register() }
        catch { _ = ConnectorUpdateFailure(.loginItem, error) }
    }

    static func finishInPersonalCopy() throws {
        guard ConnectorUpdater.canRegisterPersonalLoginItem(from: Bundle.main.bundleURL),
            UserDefaults.standard.bool(forKey: pendingKey)
        else { return }
        try SMAppService.mainApp.register()
        setPending(false)
    }

    static func cancelPendingPersonalRegistration() {
        if ConnectorUpdater.canRegisterPersonalLoginItem(from: Bundle.main.bundleURL) { setPending(false) }
    }
}

private struct ConnectorDevice: Decodable, Identifiable {
    let deviceId: String
    let deviceName: String
    let pairedAt: Double
    let status: String
    let allowSessionContent: Bool
    let allowSessionPrompt: Bool
    let allowSessionCreate: Bool
    let allowSessionAutoApprove: Bool?
    var id: String { deviceId }
}

private struct MailboxWorkspace: Decodable, Identifiable {
    let id: String
    let name: String
}

private struct MailboxGrant: Decodable, Identifiable {
    let name: String?
    let botId: String
    let userId: String
    let cloudSessionId: String
    let workspaceId: String
    let expiresAt: Double
    let status: Bool
    let start: Bool
    var id: String { userId }
}

private struct MailboxAccessRequest: Decodable, Identifiable {
    let id: String
    let name: String
    let nameFromBot: Bool
    let expiresAt: Double
    let sessionSuffix: String?
    let checkedInAt: Double?
    let replacesGrant: Bool?
    let creatorGroup: Int?

    var expiry: Date { Date(timeIntervalSince1970: expiresAt / 1_000) }
    var expired: Bool { expiry <= Date() }
}

private struct ConnectorMailbox: Decodable {
    let configured: Bool
    let phoneManagement: Bool
    let tag: String
    let workspaces: [MailboxWorkspace]
    let grants: [MailboxGrant]
    let accessRequests: [MailboxAccessRequest]?
}

private struct ConnectorEvent: Decodable {
    let version: Int
    let type: String
    let payload: String?
    let expiresAt: Double?
    let transport: String?
    let sessionDiscoveryEnabled: Bool?
    let cliDetected: Bool?
    let pairingId: String?
    let deviceName: String?
    let access: String?
    let code: String?
    let route: String?
    let phase: String?
    let status: Int?
    let devices: [ConnectorDevice]?
    let mailbox: ConnectorMailbox?
    let action: String?
}

private enum ConnectorStatus: Equatable {
    case starting
    case ready
    case awaitingApproval
    case paired
    case uninstalling
    case failed(String)

    var label: String {
        switch self {
        case .starting: return "Starting securely…"
        case .ready: return "Ready to connect"
        case .awaitingApproval: return "Review this iPhone"
        case .paired: return "iPhone connected"
        case .uninstalling: return "Removing securely…"
        case .failed: return "Needs attention"
        }
    }

    var symbol: String {
        switch self {
        case .starting: return "hourglass"
        case .ready: return "checkmark.circle.fill"
        case .awaitingApproval: return "iphone.and.arrow.forward"
        case .paired: return "checkmark.shield.fill"
        case .uninstalling: return "trash.fill"
        case .failed: return "exclamationmark.triangle.fill"
        }
    }
}

@MainActor
private final class ConnectorModel: ObservableObject {
    @Published var status: ConnectorStatus = .starting
    @Published var qrImage: NSImage?
    @Published var qrExpiresAt: Date?
    @Published var transportLabel = "Detecting private network…"
    @Published var cliDetected = false
    @Published var sessionDiscoveryEnabled = false
    @Published var pendingDeviceName: String?
    @Published var pendingPairingId: String?
    @Published var allowSessionContent = false
    @Published var launchAtLogin = false
    @Published var pairingDiagnostic: String?
    @Published var devices: [ConnectorDevice] = []
    @Published var mailbox: ConnectorMailbox?
    @Published var mailboxNotice: String?
    @Published var showingUninstallConfirmation = false
    @Published var availableUpdate: ConnectorRelease?
    @Published private(set) var updateLocation = ConnectorUpdater.InstallLocation.unavailable
    @Published var isCheckingUpdate = false
    @Published private(set) var updateRetryDate: Date?
    @Published var updateCheckMessage: String?
    @Published var isInstallingUpdate = false
    @Published var updateInstallFailure = ConnectorUpdater.restartFailureMessage(CommandLine.arguments)
    @Published var updateInstallMessage: String?

    private let runtime = ConnectorProcessSupervisor()
    private var outputBuffer = Data()
    private let maximumBufferedBytes = 65_536
    private var uninstalling = false
    private var uninstallFallbackRunning = false
    private var protectedStateRemovalConfirmed = false
    private var pairingCodeLifetime = ConnectorPairingCodeLifetime()
    private var pairingExpiryTask: Task<Void, Never>?

    init() {
        runtime.onOutput = { [weak self] data in
            Task { @MainActor in self?.consume(data) }
        }
        runtime.onError = { _ in
            // Stderr must be drained so the child cannot block, but runtime
            // diagnostics are intentionally not persisted or logged.
        }
        runtime.onTermination = { [weak self] status in
            Task { @MainActor in self?.runtimeDidTerminate(status) }
        }
        let cleanedLocal = ConnectorUpdater.cleanInterruptedInstalls(in: Bundle.main.bundleURL.deletingLastPathComponent())
        let cleanedPersonal = ConnectorUpdater.cleanInterruptedInstalls(in: ConnectorUpdater.personalDirectory)
        if (cleanedLocal || cleanedPersonal), updateInstallFailure == nil {
            updateInstallFailure = "A previous update was interrupted. Check for updates to try again."
        }
        refreshPersonalLoginItem()
        start()
        checkForUpdate()
    }

    var currentVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "Unknown"
    }

    func refreshPersonalLoginItem() {
        do { try ConnectorLoginItemTransfer.finishInPersonalCopy() }
        catch {
            _ = ConnectorUpdateFailure(.loginItem, error)
            updateInstallFailure = ConnectorUpdateStage.loginItem.failureMessage()
        }
        refreshLaunchAtLogin()
    }

    func checkForUpdate() {
        guard !isCheckingUpdate, !isInstallingUpdate, updateRetryDate == nil else { return }
        isCheckingUpdate = true
        updateCheckMessage = nil
        let installedVersion = currentVersion
        var request = URLRequest(url: ConnectorUpdater.releaseAPI)
        request.timeoutInterval = 10
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("DevinX-Connector/\(installedVersion)", forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            if let http = response as? HTTPURLResponse,
                let retryDate = ConnectorUpdater.retryDate(for: http, body: data) {
                Task { @MainActor in self?.scheduleUpdateRetry(at: retryDate) }
                return
            }
            guard
                let data,
                let http = response as? HTTPURLResponse,
                http.statusCode == 200,
                data.count <= 64_000,
                let release = try? JSONDecoder().decode(ConnectorRelease.self, from: data),
                let releaseVersion = ConnectorUpdater.releaseVersion(release),
                ConnectorUpdater.versionParts(installedVersion) != nil
            else {
                Task { @MainActor in
                    self?.isCheckingUpdate = false
                    self?.availableUpdate = nil
                    self?.updateCheckMessage = "Could not check for updates. Check your connection and try again."
                }
                return
            }
            let newer = ConnectorUpdater.isNewer(releaseVersion, than: installedVersion)
            Task { @MainActor in
                self?.isCheckingUpdate = false
                self?.updateLocation = newer ? ConnectorUpdater.preflight() : .unavailable
                self?.availableUpdate = newer ? release : nil
                self?.updateCheckMessage = newer
                    ? "An update is available."
                    : "You are up to date."
            }
        }.resume()
    }

    private func scheduleUpdateRetry(at date: Date) {
        updateRetryDate = date
        isCheckingUpdate = false
        availableUpdate = nil
        updateCheckMessage = "GitHub has temporarily limited update checks. Connector will retry at \(date.formatted(date: .abbreviated, time: .standard))."
        Task { [weak self] in
            try await ConnectorUpdater.waitToRetry(at: date)
            guard let self else { return }
            self.updateRetryDate = nil
            self.checkForUpdate()
        }
    }

    func openAvailableUpdate() {
        let url = availableUpdate?.htmlUrl ?? URL(string: "https://github.com/fenner888/Otterin/releases/latest")!
        NSWorkspace.shared.open(url)
    }

    func installUpdate(at location: ConnectorUpdater.InstallLocation = .inPlace) {
        guard !isCheckingUpdate, !isInstallingUpdate, !uninstalling,
            let release = availableUpdate,
            let version = ConnectorUpdater.releaseVersion(release),
            ConnectorUpdater.isNewer(version, than: currentVersion)
        else { return }
        updateLocation = ConnectorUpdater.preflight()
        guard location == updateLocation, location != .unavailable else {
            updateInstallFailure = "The install location changed. Review the available install option and try again."
            return
        }
        isInstallingUpdate = true
        updateInstallFailure = nil
        updateInstallMessage = location == .personal ? "Checking your Applications folder…" : "Downloading update…"
        Task {
            do {
                let existing: ConnectorUpdater.PreparedInstall?
                if location == .personal {
                    existing = try await Task.detached { try ConnectorUpdater.prepareExistingPersonal(version: version) }.value
                } else {
                    existing = nil
                }
                let staging: ConnectorUpdater.PreparedInstall
                if let existing {
                    staging = existing
                } else {
                    updateInstallMessage = "Downloading update…"
                    let assets = try ConnectorUpdater.stage(.release) { try ConnectorUpdater.assets(for: release) }
                    let workspace = try ConnectorUpdater.stage(.temporaryDirectory) {
                        try ConnectorUpdater.privateDirectory(in: FileManager.default.temporaryDirectory)
                    }
                    defer { try? FileManager.default.removeItem(at: workspace) }
                    let checksum = try await ConnectorUpdater.download(assets.checksum, into: workspace, stage: .checksumDownload)
                    let dmg = try await ConnectorUpdater.download(assets.dmg, into: workspace, stage: .imageDownload)
                    updateInstallMessage = "Verifying and preparing update…"
                    staging = try await Task.detached {
                        try ConnectorUpdater.prepare(
                            dmg: dmg, checksum: checksum, workspace: workspace, version: version, location: location
                        )
                    }.value
                }
                do {
                    try ConnectorUpdater.launchHelper(staging: staging, version: version, location: location)
                } catch {
                    try? FileManager.default.removeItem(at: staging.directory)
                    throw error
                }
                updateInstallMessage = "Restarting Otterin Connector…"
                NSApplication.shared.terminate(nil)
            } catch {
                isInstallingUpdate = false
                updateLocation = ConnectorUpdater.preflight()
                let folder = location == .personal
                    ? ConnectorUpdater.personalDirectory : Bundle.main.bundleURL.deletingLastPathComponent()
                updateInstallFailure = (error as? ConnectorUpdateFailure)?.stage.failureMessage(installDirectory: folder)
                    ?? "Could not finish installing the update."
                updateInstallMessage = nil
            }
        }
    }

    func start() {
        guard !runtime.isActive else { return }
        clearPairingCode()
        status = .starting
        outputBuffer.removeAll(keepingCapacity: false)
        guard let resources = Bundle.main.resourceURL else {
            status = .failed("The connector resources are missing.")
            return
        }
        let nodeURL = resources.appendingPathComponent("runtime/node")
        let scriptURL = resources.appendingPathComponent("connector-runtime.cjs")

        var environment: [String: String] = [
            "HOME": FileManager.default.homeDirectoryForCurrentUser.path,
            "LANG": Locale.current.identifier,
            "NODE_ENV": "production",
            "NO_COLOR": "1",
            "PATH": connectorSearchPath(),
        ]
        if let user = ProcessInfo.processInfo.environment["USER"] { environment["USER"] = user }
        if let tmpdir = ProcessInfo.processInfo.environment["TMPDIR"] { environment["TMPDIR"] = tmpdir }
        do {
            try runtime.start(
                executableURL: nodeURL,
                arguments: [scriptURL.path],
                currentDirectoryURL: FileManager.default.homeDirectoryForCurrentUser,
                environment: environment
            )
        } catch {
            status = .failed("The connector runtime could not be opened.")
        }
    }

    func stop() {
        clearPairingCode()
        send(["version": ipcVersion, "type": "shutdown"])
        runtime.stop()
    }

    func regenerateCode() {
        clearPairingCode()
        pendingDeviceName = nil
        pendingPairingId = nil
        allowSessionContent = false
        send(["version": ipcVersion, "type": "regenerate"])
    }

    func approve() {
        guard let pairingId = pendingPairingId else { return }
        send([
            "version": ipcVersion,
            "type": "approve",
            "pairingId": pairingId,
            "allowSessionContent": allowSessionContent,
        ])
    }

    func deny() {
        guard let pairingId = pendingPairingId else { return }
        send(["version": ipcVersion, "type": "deny", "pairingId": pairingId])
        pendingDeviceName = nil
        pendingPairingId = nil
        allowSessionContent = false
    }

    func updateDevice(
        _ device: ConnectorDevice,
        content: Bool? = nil,
        prompt: Bool? = nil,
        create: Bool? = nil,
        autoApprove: Bool? = nil
    ) {
        send([
            "version": ipcVersion,
            "type": "update_device",
            "deviceId": device.deviceId,
            "allowSessionContent": content ?? device.allowSessionContent,
            "allowSessionPrompt": prompt ?? device.allowSessionPrompt,
            "allowSessionCreate": create ?? device.allowSessionCreate,
            "allowSessionAutoApprove": autoApprove ?? (device.allowSessionAutoApprove == true),
        ])
    }

    func revokeDevice(_ device: ConnectorDevice) {
        send(["version": ipcVersion, "type": "revoke_device", "deviceId": device.deviceId])
    }

    func revokeDevices(_ devices: [ConnectorDevice]) {
        for device in devices {
            revokeDevice(device)
        }
    }

    func mailboxCommand(_ type: String, _ fields: [String: Any] = [:]) {
        mailboxNotice = nil
        var command = fields
        command["version"] = ipcVersion
        command["type"] = type
        send(command)
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                if SMAppService.mainApp.status != .notRegistered { try SMAppService.mainApp.unregister() }
            }
            ConnectorLoginItemTransfer.cancelPendingPersonalRegistration()
            refreshLaunchAtLogin()
        } catch {
            launchAtLogin = SMAppService.mainApp.status == .enabled
            status = .failed("Launch at login could not be updated.")
        }
    }

    func uninstall() {
        guard !uninstalling, !isInstallingUpdate else { return }
        uninstalling = true
        protectedStateRemovalConfirmed = false
        status = .uninstalling
        if runtime.isRunning {
            send(["version": ipcVersion, "type": "reset"])
        } else {
            removeProtectedStateWithHelper()
        }
    }

    private func removeProtectedStateWithHelper() {
        guard uninstalling, !uninstallFallbackRunning else { return }
        guard let resources = Bundle.main.resourceURL else {
            uninstalling = false
            status = .failed("The connector resources are missing.")
            return
        }

        uninstallFallbackRunning = true
        let task = Process()
        task.executableURL = resources.appendingPathComponent("macos-keychain-helper")
        task.arguments = ["delete", keychainService, keychainAccount]
        task.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        task.terminationHandler = { [weak self] terminated in
            Task { @MainActor in
                guard let self else { return }
                self.uninstallFallbackRunning = false
                guard self.uninstalling else { return }
                guard terminated.terminationStatus == 0 else {
                    self.uninstalling = false
                    self.status = .failed("The connector could not remove its protected local data.")
                    return
                }
                self.protectedStateRemovalConfirmed = true
                self.finishUninstall()
            }
        }
        do {
            try task.run()
        } catch {
            uninstallFallbackRunning = false
            uninstalling = false
            status = .failed("The connector could not remove its protected local data.")
        }
    }

    private func refreshLaunchAtLogin() {
        launchAtLogin = SMAppService.mainApp.status == .enabled
    }

    private func connectorSearchPath() -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return [
            "\(home)/.local/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ].joined(separator: ":")
    }

    private func consume(_ data: Data) {
        outputBuffer.append(data)
        if outputBuffer.count > maximumBufferedBytes {
            outputBuffer.removeAll(keepingCapacity: false)
            status = .failed("The connector returned an invalid response.")
            stop()
            return
        }
        while let newline = outputBuffer.firstIndex(of: 0x0A) {
            let line = outputBuffer.prefix(upTo: newline)
            outputBuffer.removeSubrange(...newline)
            guard !line.isEmpty else { continue }
            do {
                let event = try JSONDecoder().decode(ConnectorEvent.self, from: Data(line))
                guard event.version == ipcVersion else {
                    status = .failed("The connector needs to be updated.")
                    continue
                }
                handle(event)
            } catch {
                status = .failed("The connector returned an invalid response.")
            }
        }
    }

    private func runtimeDidTerminate(_ terminationStatus: Int32) {
        clearPairingCode()
        pendingPairingId = nil
        pendingDeviceName = nil
        if uninstalling {
            if !protectedStateRemovalConfirmed {
                removeProtectedStateWithHelper()
            }
            return
        }
        if case .failed = status { return }
        status = .failed(terminationStatus == 0
            ? "The connector stopped."
            : "The connector could not start securely.")
    }

    private func handle(_ event: ConnectorEvent) {
        switch event.type {
        case "pairing_offer":
            clearPairingCode()
            guard let payload = event.payload,
                  let expiresAt = event.expiresAt,
                  expiresAt.isFinite,
                  expiresAt > Date().timeIntervalSince1970 * 1_000,
                  let image = ConnectorPairingCode.render(payload) else {
                status = .failed("The pairing code could not be rendered.")
                return
            }
            qrImage = image
            // The controller emits a fresh offer only after pending review ends.
            pendingPairingId = nil
            pendingDeviceName = nil
            allowSessionContent = false
            let expiry = Date(timeIntervalSince1970: expiresAt / 1_000)
            qrExpiresAt = expiry
            pairingCodeLifetime.receive(expiresAt: expiry)
            schedulePairingExpiry(expiry)
            if pendingPairingId == nil { status = .ready }
        case "ready":
            guard event.transport == "tailscale_vpn" else {
                status = .failed("This Connector version requires Tailscale.")
                return
            }
            transportLabel = "Tailscale connected"
            cliDetected = event.cliDetected ?? false
            sessionDiscoveryEnabled = event.sessionDiscoveryEnabled ?? false
            if pendingPairingId == nil { status = .ready }
        case "pairing_review":
            pendingPairingId = event.pairingId
            pendingDeviceName = event.deviceName
            status = .awaitingApproval
        case "pairing_diagnostic":
            guard let route = event.route,
                  let phase = event.phase,
                  let responseStatus = event.status else { return }
            let action = route == "protected_request"
                ? "Protected request"
                : route == "pairing_submit" ? "Pairing request" : "Approval check"
            pairingDiagnostic = "\(action) · \(phase) · HTTP \(responseStatus)"
        case "pairing_complete":
            pendingPairingId = nil
            pendingDeviceName = nil
            allowSessionContent = false
            status = .paired
            regenerateCode()
        case "reset_complete":
            protectedStateRemovalConfirmed = true
            finishUninstall()
        case "devices":
            devices = (event.devices ?? []).sorted {
                if $0.pairedAt != $1.pairedAt { return $0.pairedAt > $1.pairedAt }
                return $0.deviceId > $1.deviceId
            }
        case "mailbox":
            mailbox = event.mailbox
            mailboxNotice = nil
        case "mailbox_audit":
            if event.action == "poll_failed" || event.action == "reply_failed" {
                mailboxNotice = "Check the mailbox token, organization, and Devin permissions."
            }
        case "error":
            if event.code == "mailbox_access_same_creator" {
                mailboxNotice = sameBotRequests
                return
            }
            if event.code == "mailbox_access_unavailable" {
                mailboxNotice = "This access request expired or was already decided."
                return
            }
            if event.code == "mailbox_failed" {
                mailboxNotice = "Could not update the Bot mailbox. Check the fields and try again."
                return
            }
            if event.code == "pairing_expired" {
                clearPairingCode()
                pendingPairingId = nil
                pendingDeviceName = nil
                allowSessionContent = false
                return
            }
            let message: String
            switch event.code {
            case "command_invalid": message = "The connector received an invalid local command."
            case "tailscale_unavailable": message = "Connect this Mac to Tailscale, then try again."
            case "unsupported_platform": message = "This connector build does not support this Mac."
            case "uninstall_failed": message = "The connector could not remove its protected local data."
            default: message = "The secure connector could not complete that action."
            }
            if event.code == "uninstall_failed" { uninstalling = false }
            if event.code == "tailscale_unavailable" { clearPairingCode() }
            status = .failed(message)
        default:
            status = .failed("The connector needs to be updated.")
        }
    }

    private func finishUninstall() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            uninstalling = false
            status = .failed("Launch at login could not be removed. Try uninstalling again.")
            return
        }

        NSWorkspace.shared.recycle([Bundle.main.bundleURL]) { _, error in
            Task { @MainActor in
                if error != nil {
                    self.uninstalling = false
                    self.status = .failed(
                        "Protected data was removed, but the app could not be moved to Trash. Quit and move it there manually."
                    )
                    return
                }
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private func send(_ value: [String: Any]) {
        guard
            JSONSerialization.isValidJSONObject(value),
            let data = try? JSONSerialization.data(withJSONObject: value),
            data.count < 16_384
        else { return }
        var line = data
        line.append(0x0A)
        if !runtime.write(line) {
            status = .failed("The connector stopped responding.")
        }
    }

    private func clearPairingCode() {
        pairingExpiryTask?.cancel()
        pairingExpiryTask = nil
        pairingCodeLifetime.clear()
        qrImage = nil
        qrExpiresAt = nil
    }

    private func schedulePairingExpiry(_ expiry: Date) {
        pairingExpiryTask = Task { [weak self] in
            // Capped sleep also tolerates a corrupt runtime expiry without overflow.
            let delay = min(900, max(0, expiry.timeIntervalSinceNow))
            do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            catch { return }
            guard let self, !Task.isCancelled else { return }
            guard self.pairingCodeLifetime.consumeExpiry(now: Date()) else {
                self.schedulePairingExpiry(expiry)
                return
            }
            self.qrImage = nil
            self.qrExpiresAt = nil
            // The controller owns refresh and the separate approval lifetime.
            // This UI timer only hides stale offers if its event loop is delayed.
        }
    }
}

// The same transparent artwork used by the iPhone and Windows Connector.
// Trim transparent padding so the visible wordmark aligns with its subtitle.
private enum ConnectorBrand {
    static let otter = image("icon-transparent")
    static let wordmark = image("wordmark-transparent", trim: true)
    static let wordmarkOnLight = image("wordmark-onlight", trim: true)

    static func image(_ name: String, trim: Bool = false) -> NSImage {
        guard let url = Bundle.main.url(forResource: name, withExtension: "png"),
              let source = NSImage(contentsOf: url) else { return NSImage(size: .zero) }
        guard trim, let data = source.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: data), let cgImage = bitmap.cgImage else { return source }
        var left = bitmap.pixelsWide
        var top = bitmap.pixelsHigh
        var right = 0
        var bottom = 0
        for y in 0..<bitmap.pixelsHigh {
            for x in 0..<bitmap.pixelsWide where (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0 {
                left = min(left, x)
                top = min(top, y)
                right = max(right, x + 1)
                bottom = max(bottom, y + 1)
            }
        }
        guard right > left, bottom > top,
              let cropped = cgImage.cropping(to: CGRect(x: left, y: top, width: right - left, height: bottom - top)) else { return source }
        return NSImage(cgImage: cropped, size: NSSize(width: cropped.width, height: cropped.height))
    }

    static var menuBarIcon: NSImage {
        let image = NSImage(size: NSSize(width: 20, height: 20), flipped: false) { rect in
            otter.draw(in: rect)
            return true
        }
        image.isTemplate = true
        return image
    }
}

private struct ConnectorCardStyle: GroupBoxStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            configuration.label.font(.system(size: 16, weight: .semibold))
            configuration.content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
    }
}

private struct StatusRow: View {
    let symbol: String
    let title: String
    let detail: String
    let available: Bool

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .foregroundStyle(available ? .green : .secondary)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 15, weight: .semibold))
                Text(detail).font(.system(size: 14)).foregroundStyle(.secondary)
            }
            Spacer()
        }
    }
}

private struct MailboxAccessRequests: View {
    @ObservedObject var model: ConnectorModel
    let requests: [MailboxAccessRequest]
    let workspaces: [MailboxWorkspace]
    @State private var selectedWorkspace: String?
    @State private var status = true
    @State private var start = false
    @State private var days = 1

    private var workspaceId: String {
        workspaces.first { $0.id == selectedWorkspace }?.id ?? workspaces.first?.id ?? ""
    }

    private var scope: [String: Any] {
        ["workspaceId": workspaceId, "status": status, "start": start, "durationDays": days]
    }

    private var canAllow: Bool { !workspaceId.isEmpty && (status || start) }

    private func send(_ command: [String: Any]) {
        model.mailboxCommand("mailbox_access", ["command": command])
    }

    var body: some View {
        TimelineView(.explicit(Set([Date()] + requests.map(\.expiry)).sorted())) { context in
            let active = requests.filter { $0.expiry > max(context.date, Date()) }
            if !active.isEmpty {
                Divider()
                requestList(active)
            }
        }
    }

    private func requestList(_ active: [MailboxAccessRequest]) -> some View {
        let creators = active.compactMap(\.creatorGroup)
        let sameCreator = Set(creators).count != creators.count
        return VStack(alignment: .leading, spacing: 12) {
            Text("Bot access requests").font(.system(size: 16, weight: .semibold))
            Text("Grant settings for the requests below").foregroundStyle(.secondary)
            Picker("Workspace", selection: Binding(get: { workspaceId }, set: { selectedWorkspace = $0 })) {
                if workspaces.isEmpty { Text("No workspace available").tag("") }
                ForEach(workspaces) { workspace in
                    Text("\(workspace.name) · \(workspace.id.suffix(8))").tag(workspace.id)
                }
            }
            Toggle("Read workspace status", isOn: $status)
            Toggle("Request starts (iPhone approval required)", isOn: $start)
            Stepper("Expires in \(days) day(s)", value: $days, in: 1...30)
            if active.count > 1 {
                Button("Allow all") {
                    guard canAllow, !sameCreator, !active.contains(where: \.expired) else { return }
                    send(["action": "allow_all_access", "requestIds": active.map(\.id), "scope": scope])
                }
                .disabled(!canAllow || sameCreator)
                if sameCreator { Text(sameBotRequests).foregroundStyle(.secondary) }
            }
            ForEach(active) { request in
                VStack(alignment: .leading, spacing: 8) {
                    Divider()
                    HStack(spacing: 10) {
                        Text(String(request.name.prefix(1)).uppercased())
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 36, height: 36)
                            .background(Color.accentColor.opacity(0.12), in: Circle())
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("\(request.name) wants access").font(.system(size: 16, weight: .semibold))
                            if request.nameFromBot {
                                Text("Name given by the Bot").foregroundStyle(.secondary)
                            }
                            if let suffix = request.sessionSuffix, let checkedInAt = request.checkedInAt {
                                let time = Date(timeIntervalSince1970: checkedInAt / 1_000).formatted(date: .omitted, time: .shortened)
                                Text("Session …\(suffix) · \(time)").foregroundStyle(.secondary)
                            }
                        }
                    }
                    if request.replacesGrant == true {
                        Text("Allowing replaces this Bot's current grant")
                            .foregroundStyle(.secondary)
                    }
                    HStack {
                        Button("Allow") {
                            guard canAllow, !request.expired else { return }
                            send(["action": "allow_access", "requestId": request.id, "scope": scope])
                        }
                        .accessibilityLabel("Allow \(request.name)")
                        .disabled(!canAllow || request.expired)
                        Button("Dismiss") {
                            guard !request.expired else { return }
                            send(["action": "dismiss_access", "requestId": request.id])
                        }
                        .accessibilityLabel("Dismiss \(request.name)")
                        .disabled(request.expired)
                    }
                }
            }
        }
        .font(.system(size: 14))
    }
}

private struct MailboxView: View {
    @ObservedObject var model: ConnectorModel
    @State private var pat = ""
    @State private var orgId = ""
    @State private var phoneManagement = false
    @State private var botId = ""
    @State private var userId = ""
    @State private var cloudSessionId = ""
    @State private var workspaceId = ""
    @State private var days = 1
    @State private var status = true
    @State private var start = false
    @State private var disconnecting = false
    @State private var copiedCheckIn = false

    private func grantError(workspaces: [MailboxWorkspace]) -> String? {
        if botId.range(of: #"\Abot-[A-Za-z0-9_-]{1,124}\z"#, options: .regularExpression) == nil {
            return "Bot ID must start with bot- and contain 5 to 128 letters, numbers, hyphens, or underscores."
        }
        if userId.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) == nil {
            return "Devin creator user ID must contain 1 to 128 letters, numbers, hyphens, or underscores."
        }
        if cloudSessionId.range(of: #"\Adevin-[A-Za-z0-9_-]{0,122}\z"#, options: .regularExpression) == nil {
            return "Cloud session ID must start with devin- and contain at most 128 letters, numbers, hyphens, or underscores."
        }
        if workspaceId.range(of: #"\Aworkspace_[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) == nil ||
            !workspaces.contains(where: { $0.id == workspaceId }) {
            return "Choose an available workspace."
        }
        if !status && !start { return "Choose at least one action." }
        if !(1...30).contains(days) { return "Enter an expiry from 1 to 30 days." }
        return nil
    }

    var body: some View {
        GroupBox("Bot mailbox") {
            VStack(alignment: .leading, spacing: 8) {
                Button("Refresh mailbox and workspaces") { model.mailboxCommand("mailbox_list") }
                if let notice = model.mailboxNotice { Text(notice).foregroundStyle(.red) }
                if let mailbox = model.mailbox {
                    Text(mailbox.configured ? "Enabled" : "Off")
                    TextField("Devin organization ID", text: $orgId)
                    SecureField("Devin personal access token", text: $pat)
                    Toggle("Allow paired iPhones to manage grants", isOn: $phoneManagement)
                    Button("Save mailbox configuration") {
                        model.mailboxCommand("mailbox_configure", ["credentials": [
                            "orgId": orgId, "pat": pat, "phoneManagement": phoneManagement
                        ]])
                        pat = ""
                    }
                    .disabled(pat.isEmpty || orgId.isEmpty)
                    if mailbox.configured {
                        Button("Disconnect mailbox", role: .destructive) { disconnecting = true }
                            .confirmationDialog("Disconnect mailbox and clear all grants?", isPresented: $disconnecting) {
                                Button("Disconnect", role: .destructive) { model.mailboxCommand("mailbox_disconnect") }
                            }
                        Text("Mailbox tag: \(mailbox.tag)").textSelection(.enabled)
                        Button(copiedCheckIn ? "Bot check-in message copied" : "Copy Bot check-in message") {
                            let instruction = """
                            In a dedicated Cloud session tagged \(mailbox.tag), post the following as a Devin-authored message, replacing the example Bot ID and name with your own:
                            OTTERIN_MAILBOX_V1 {"action":"hello","botId":"bot-YOUR-ID","name":"Your name"}
                            """
                            NSPasteboard.general.clearContents()
                            copiedCheckIn = NSPasteboard.general.setString(instruction, forType: .string)
                        }
                        if let requests = mailbox.accessRequests, !requests.isEmpty {
                            MailboxAccessRequests(model: model, requests: requests, workspaces: mailbox.workspaces)
                        }
                        ForEach(mailbox.grants) { grant in
                            VStack(alignment: .leading) {
                                Text(grant.name.flatMap { $0.isEmpty ? nil : $0 } ?? "Connected Bot").font(.system(size: 15, weight: .semibold))
                                Text("Workspace: \(mailbox.workspaces.first { $0.id == grant.workspaceId }?.name ?? "Workspace unavailable")")
                                Text([grant.status ? "Read status" : nil, grant.start ? "Request starts (iPhone approval)" : nil].compactMap { $0 }.joined(separator: " · "))
                                    .foregroundStyle(.secondary)
                                Text("Expires \(Date(timeIntervalSince1970: grant.expiresAt / 1_000).formatted(date: .abbreviated, time: .shortened))")
                                    .foregroundStyle(.secondary)
                                DisclosureGroup("Details") {
                                    VStack(alignment: .leading, spacing: 8) {
                                        Text("Bot ID: \(grant.botId)")
                                        Text("Creator ID: \(grant.userId)")
                                        Text("Session ID: \(grant.cloudSessionId)")
                                        Text("Workspace ID: \(grant.workspaceId)")
                                    }
                                    .textSelection(.enabled)
                                }
                                Button("Revoke grant", role: .destructive) {
                                    model.mailboxCommand("mailbox_revoke", ["userId": grant.userId])
                                }
                            }
                            .padding(.vertical, 12)
                        }
                        Divider()
                        DisclosureGroup("Add manually") {
                            VStack(alignment: .leading, spacing: 8) {
                                TextField("Bot ID", text: $botId)
                                TextField("Devin creator user ID", text: $userId)
                                TextField("Cloud session ID", text: $cloudSessionId)
                                Picker("Workspace", selection: $workspaceId) {
                                    Text("Choose a workspace").tag("")
                                    ForEach(mailbox.workspaces) { workspace in
                                        Text("\(workspace.name) · \(workspace.id.suffix(8))").tag(workspace.id)
                                    }
                                }
                                if !workspaceId.isEmpty { Text("Workspace ID: \(workspaceId)").font(.system(size: 14)).textSelection(.enabled) }
                                Toggle("Read workspace status", isOn: $status)
                                Toggle("Request starts (iPhone approval required)", isOn: $start)
                                Stepper("Expires in \(days) day(s)", value: $days, in: 1...30)
                                let validationError = grantError(workspaces: mailbox.workspaces)
                                if let validationError {
                                    Text(validationError).foregroundStyle(.red)
                                }
                                Button("Save grant") {
                                    guard grantError(workspaces: mailbox.workspaces) == nil else { return }
                                    model.mailboxCommand("mailbox_grant", ["grant": [
                                        "botId": botId, "userId": userId, "cloudSessionId": cloudSessionId,
                                        "workspaceId": workspaceId, "status": status, "start": start,
                                        "expiresAt": Int64(Date().timeIntervalSince1970 * 1_000) + Int64(days) * 86_400_000
                                    ]])
                                }
                                .disabled(validationError != nil)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(6)
        }
        .onAppear { phoneManagement = model.mailbox?.phoneManagement ?? false }
        .onChange(of: model.mailbox?.phoneManagement) { value in phoneManagement = value ?? false }
    }
}

private struct ConnectorView: View {
    @ObservedObject var model: ConnectorModel
    @State private var showingOlderDevicesConfirmation = false
    @State private var selectedPage = Page.thisMac
    @Environment(\.colorScheme) private var colorScheme

    private enum Page: CaseIterable { case thisMac, botAccess, settings }

    private var header: some View {
        HStack(spacing: 18) {
            Image(nsImage: ConnectorBrand.otter)
                .resizable()
                .scaledToFit()
                .frame(width: 80, height: 80)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 6) {
                Image(nsImage: colorScheme == .dark ? ConnectorBrand.wordmark : ConnectorBrand.wordmarkOnLight)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 160, height: 39, alignment: .leading)
                    .accessibilityLabel("Otterin")
                Text("Connector")
                    .font(.system(size: 22, weight: .semibold))
                Button { selectedPage = .thisMac } label: {
                    Label(model.status.label, systemImage: model.status.symbol)
                        .foregroundStyle(statusColor)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.plain)
                .help("Show this Mac’s connection")
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 28)
        .padding(.top, 32)
    }

    var body: some View {
        VStack(spacing: 18) {
            header
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let count = model.mailbox?.accessRequests?.filter { $0.expiry > context.date }.count ?? 0
                Picker("Connector page", selection: $selectedPage) {
                    Text("This Mac").tag(Page.thisMac)
                    Text(count > 0 ? "Bot access (\(count))" : "Bot access").tag(Page.botAccess)
                    Text(model.availableUpdate == nil ? "Settings" : "Settings · Update").tag(Page.settings)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .onMoveCommand { direction in
                    guard direction == .left || direction == .right,
                          let index = Page.allCases.firstIndex(of: selectedPage) else { return }
                    let next = max(0, min(Page.allCases.count - 1, index + (direction == .right ? 1 : -1)))
                    selectedPage = Page.allCases[next]
                }
                .padding(.horizontal, 28)
            }
            ScrollView {
                VStack(spacing: 22) {
                    switch selectedPage {
                    case .thisMac:
                        connectionStatus
                        pairing
                        pairedDevices
                        connectionFailure
                    case .botAccess:
                        MailboxView(model: model)
                    case .settings:
                        updateSettings
                        appSettings
                    }
                }
                .padding(.horizontal, 28)
                .padding(.bottom, 28)
                .padding(.top, 4)
                .frame(maxWidth: .infinity)
            }
            .id(selectedPage)
        }
        .frame(minWidth: 520, minHeight: 700)
        .font(.system(size: 14))
        .buttonStyle(.bordered)
        .controlSize(.large)
        .tint(colorScheme == .dark
            ? Color(red: 68 / 255, green: 137 / 255, blue: 1)
            : Color(red: 49 / 255, green: 124 / 255, blue: 1))
        .groupBoxStyle(ConnectorCardStyle())
        .background(Color(nsColor: .windowBackgroundColor))
        .onChange(of: model.pendingDeviceName) { name in
            if name != nil { selectedPage = .thisMac }
        }
    }

    @ViewBuilder private var connectionStatus: some View {
        GroupBox {
            VStack(spacing: 14) {
                StatusRow(
                    symbol: "network",
                    title: "Tailscale",
                    detail: model.transportLabel,
                    available: model.status != .starting
                )
                Divider()
                StatusRow(
                    symbol: "terminal",
                    title: "Devin for Terminal",
                    detail: model.cliDetected ? "Detected securely" : "Not detected — pairing only",
                    available: model.cliDetected
                )
            }
            .padding(6)
        }
    }

    @ViewBuilder private var pairing: some View {
        if let deviceName = model.pendingDeviceName {
            GroupBox("Pairing request") {
                VStack(alignment: .leading, spacing: 14) {
                    Label(deviceName, systemImage: "iphone")
                        .font(.system(size: 15, weight: .semibold))
                    Text("Approve only if this is the iPhone in your hand.")
                        .font(.system(size: 14))
                        .foregroundStyle(.secondary)
                    Toggle("Allow session titles and message history", isOn: $model.allowSessionContent)
                    Text("Message steering is a separate permission added after read-only pairing is validated.")
                        .font(.system(size: 14))
                        .foregroundStyle(.secondary)
                    HStack {
                        Button("Deny", role: .destructive) { model.deny() }
                        Spacer()
                        Button("Approve iPhone") { model.approve() }
                            .buttonStyle(.borderedProminent)
                    }
                }
                .padding(6)
            }
        } else if let qrImage = model.qrImage {
            VStack(spacing: 12) {
                Image(nsImage: qrImage)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 360, height: 360)
                    .accessibilityLabel("Otterin iPhone pairing QR code")
                Text("On iPhone: Otterin → Your computer → Pair a computer → Scan pairing code")
                    .font(.system(size: 14))
                    .multilineTextAlignment(.center)
                Text("The code refreshes automatically and is valid only for this local device.")
                    .font(.system(size: 14))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button("Generate new code") { model.regenerateCode() }
            }
        }

        if let diagnostic = model.pairingDiagnostic {
            Text(diagnostic)
                .font(.system(size: 14, design: .monospaced))
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
    }

    @ViewBuilder private var pairedDevices: some View {
        if !model.devices.isEmpty {
            let activeDevices = model.devices.filter { $0.status == "active" }
            let keep = activeDevices.first
            let older = Array(activeDevices.dropFirst())

            GroupBox("Paired iPhones") {
                VStack(spacing: 0) {
                    if !older.isEmpty, let keep = keep {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.orange)
                                Text("\(older.count) older iPhone\(older.count == 1 ? "" : "s") can still connect to this Mac. Revoke any you no longer use.")
                                    .foregroundStyle(.secondary)
                            }
                            Button("Revoke older iPhones…", role: .destructive) {
                                showingOlderDevicesConfirmation = true
                            }
                            .confirmationDialog(
                                "Revoke \(older.count) older iPhone\(older.count == 1 ? "" : "s")?",
                                isPresented: $showingOlderDevicesConfirmation,
                                titleVisibility: .visible
                            ) {
                                Button("Revoke \(older.count)", role: .destructive) {
                                    model.revokeDevices(older)
                                }
                                Button("Cancel", role: .cancel) {}
                            } message: {
                                Text("Only \(keep.deviceName), paired \(Date(timeIntervalSince1970: keep.pairedAt / 1_000).formatted(date: .abbreviated, time: .shortened)), stays connected. Revoked iPhones must pair again.")
                            }
                        }
                        .padding(12)
                        Divider()
                    }
                    ForEach(model.devices) { device in
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Label(device.deviceName, systemImage: "iphone")
                                    .font(.system(size: 15, weight: .semibold))
                                Spacer()
                                if device.id == keep?.id {
                                    Text("Most recent")
                                        .font(.system(size: 14))
                                        .foregroundStyle(.blue)
                                }
                                Text(device.status == "active" ? "Active" : "Revoked")
                                    .font(.system(size: 14))
                                    .foregroundStyle(device.status == "active" ? .green : .secondary)
                            }
                            Text("Paired \(Date(timeIntervalSince1970: device.pairedAt / 1_000).formatted(date: .abbreviated, time: .shortened))")
                                .font(.system(size: 14))
                                .foregroundStyle(.secondary)
                            Toggle("Read session titles and history", isOn: Binding(
                                get: { device.allowSessionContent },
                                set: { model.updateDevice(device, content: $0) }
                            ))
                            .disabled(device.status != "active")
                            Toggle("Send messages to sessions", isOn: Binding(
                                get: { device.allowSessionPrompt },
                                set: { model.updateDevice(device, prompt: $0) }
                            ))
                            .disabled(device.status != "active")
                            Toggle("Create new sessions", isOn: Binding(
                                get: { device.allowSessionCreate },
                                set: { model.updateDevice(device, create: $0) }
                            ))
                            .disabled(device.status != "active")
                            Toggle("Allow auto-approve", isOn: Binding(
                                get: { device.allowSessionAutoApprove == true },
                                set: { model.updateDevice(device, autoApprove: $0) }
                            ))
                            .disabled(device.status != "active")
                            if device.status == "active" {
                                Button("Revoke iPhone", role: .destructive) {
                                    model.revokeDevice(device)
                                }
                            }
                        }
                        .padding(.vertical, 12)
                        if device.id != model.devices.last?.id { Divider() }
                    }
                }
                .padding(6)
            }
        }
    }

    @ViewBuilder private var connectionFailure: some View {
        if case let .failed(message) = model.status {
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    Text(message).foregroundStyle(.red)
                    Button("Try again") { model.start() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(6)
            }
        }
    }

    @ViewBuilder private var updateSettings: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Connector \(model.currentVersion)").font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button(model.isCheckingUpdate ? "Checking…" : "Check for updates") {
                        model.checkForUpdate()
                    }
                    .disabled(model.isCheckingUpdate || model.isInstallingUpdate)
                    .disabled(model.updateRetryDate != nil)
                    .accessibilityLabel("Check for Otterin Connector updates")
                }
                if let message = model.updateCheckMessage {
                    Text(message).font(.system(size: 14)).foregroundStyle(.secondary)
                }
                if let message = model.updateInstallMessage {
                    Text(message).font(.system(size: 14)).foregroundStyle(.secondary)
                }
                if let failure = model.updateInstallFailure {
                    Text(failure)
                        .font(.system(size: 14))
                        .foregroundStyle(.secondary)
                    Button("Open release page") { model.openAvailableUpdate() }
                }
            }
            .padding(6)
        }

        if let update = model.availableUpdate {
            GroupBox {
                HStack(spacing: 12) {
                    Image(systemName: "arrow.down.circle.fill")
                        .foregroundStyle(.blue)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Update available").font(.system(size: 15, weight: .semibold))
                        Text(updateDescription(for: update))
                            .font(.system(size: 14))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    switch model.updateLocation {
                    case .inPlace:
                        Button("Install update") { model.installUpdate() }
                            .disabled(model.isCheckingUpdate || model.isInstallingUpdate)
                    case .personal:
                        Button("Install for my account") { model.installUpdate(at: .personal) }
                            .disabled(model.isCheckingUpdate || model.isInstallingUpdate)
                    case .unavailable:
                        if model.updateInstallFailure == nil {
                            Button("Open release page") { model.openAvailableUpdate() }
                        }
                    }
                }
                .padding(6)
            }
        }
    }

    private func updateDescription(for update: ConnectorRelease) -> String {
        switch model.updateLocation {
        case .inPlace:
            return "\(update.tagName) will be verified and installed on this Mac. Connector will restart. Your pairing is kept."
        case .personal:
            return "You can’t replace the shared copy. Install \(update.tagName) in ~/Applications and open it from there. The shared copy and your pairing stay unchanged."
        case .unavailable:
            return "Connector can’t install \(update.tagName) here. Open the release page for the signed disk image."
        }
    }

    @ViewBuilder private var appSettings: some View {
        Toggle("Open Otterin Connector when I log in", isOn: Binding(
            get: { model.launchAtLogin },
            set: { model.setLaunchAtLogin($0) }
        ))
        .toggleStyle(.switch)

        Text("You can close this window. Otterin Connector keeps running from the menu bar until you choose Quit.")
            .font(.system(size: 14))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)

        Text("Version \(model.currentVersion)")
            .font(.system(size: 14, design: .monospaced))
            .foregroundStyle(.primary)

        Button("Uninstall Otterin Connector", role: .destructive) {
            model.showingUninstallConfirmation = true
        }
        .disabled(model.isInstallingUpdate)
        .disabled(model.status == .uninstalling)
        .alert(
            "Uninstall Otterin Connector?",
            isPresented: $model.showingUninstallConfirmation
        ) {
            Button("Cancel", role: .cancel) {}
            Button("Uninstall", role: .destructive) { model.uninstall() }
        } message: {
            Text(
                "This removes the app, disables launch at login, and deletes this Mac’s Connector identity and paired-iPhone permissions. Pairing must be completed again after reinstalling."
            )
        }

        Text("Otterin is an independent, unofficial client and is not affiliated with Cognition AI.")
            .font(.system(size: 14))
            .foregroundStyle(.primary)
    }

    private var statusColor: Color {
        switch model.status {
        case .failed: return .red
        case .awaitingApproval: return .orange
        case .ready, .paired: return .green
        case .starting, .uninstalling: return .secondary
        }
    }
}

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var model: ConnectorModel?
    private var launchLock: Int32 = -1
    private var window: NSWindow?
    private var statusItem: NSStatusItem?
    private var statusMenuItem: NSMenuItem?
    private var statusSubscription: AnyCancellable?

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMainMenu()
        Task { await startConnector() }
    }

    private var runningCopies: [NSRunningApplication] {
        guard let identifier = Bundle.main.bundleIdentifier else { return [] }
        return NSRunningApplication.runningApplications(withBundleIdentifier: identifier).filter {
            $0.processIdentifier != getpid() && !$0.isTerminated
                && ConnectorUpdater.isCurrentUserProcess($0.processIdentifier)
        }
    }

    private func startConnector() async {
        let source = Bundle.main.bundleURL.standardizedFileURL
        let personal = ConnectorUpdater.personalApp
        let shared = URL(fileURLWithPath: "/Applications/Otterin Connector.app", isDirectory: true)
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let fromVolume = ConnectorUpdater.isVolumeLaunch(source)
        let fromPersonal = source.path == personal.path
        if fromVolume || source.deletingLastPathComponent().path == "/Applications" {
            let personalVersion = ConnectorUpdater.verifiedLaunchVersion(personal, against: source)
            let sharedVersion = fromVolume ? ConnectorUpdater.verifiedLaunchVersion(shared, against: source) : nil
            let target: URL?
            if ConnectorUpdater.shouldOpenPersonalCopy(personalVersion, insteadOf: fromVolume ? sharedVersion : version) {
                target = personal
            } else {
                target = sharedVersion == nil ? nil : shared
            }
            if let target {
                var transfer = ConnectorLoginItemTransfer()
                do {
                    if !fromVolume && SMAppService.mainApp.status == .enabled {
                        try transfer.removeSharedRegistration()
                    }
                    try await openCopy(at: target)
                    NSApplication.shared.terminate(nil)
                } catch {
                    transfer.restoreSharedRegistration()
                    endLaunch("Could not open the installed copy. Open Otterin Connector from its Applications folder and try again.")
                }
                return
            }
        }
        if fromVolume {
            endLaunch("Drag Otterin Connector to Applications, then open that copy.")
            return
        }

        let home = FileManager.default.homeDirectoryForCurrentUser
        launchLock = open(home.appendingPathComponent(".otterin-connector.lock").path,
            O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
        var info = stat()
        guard launchLock >= 0, fstat(launchLock, &info) == 0, info.st_uid == getuid(),
            (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG), info.st_nlink == 1,
            (info.st_mode & 0o077) == 0
        else {
            endLaunch("Could not check whether Otterin Connector is already running.")
            return
        }

        var retiring = Set<pid_t>()
        var requested = Set<pid_t>()
        for _ in 0..<100 {
            let locked = flock(launchLock, LOCK_EX | LOCK_NB) == 0
            let peers = runningCopies
            var waitingForPeer = peers.contains { requested.contains($0.processIdentifier) }
            for peer in peers where !requested.contains(peer.processIdentifier) {
                let pid = peer.processIdentifier
                let peerURL = peer.bundleURL?.standardizedFileURL
                let replace: Bool
                if let peerURL, peerURL.path != source.path,
                    let peerVersion = ConnectorUpdater.verifiedLaunchVersion(peerURL, against: source) {
                    replace = ConnectorUpdater.isVolumeLaunch(peerURL)
                        || ConnectorUpdater.prefersLaunch(
                            version, personal: fromPersonal, over: peerVersion, currentPersonal: peerURL.path == personal.path
                        )
                } else {
                    replace = false
                }
                if replace {
                    waitingForPeer = true
                    let capacity = proc_listchildpids(pid, nil, 0)
                    if capacity > 0 {
                        var children = [pid_t](repeating: 0, count: Int(capacity))
                        let count = children.withUnsafeMutableBytes {
                            proc_listchildpids(pid, $0.baseAddress, Int32($0.count))
                        }
                        retiring.formUnion(children.prefix(Int(max(0, count))).filter { $0 > 0 })
                    }
                    if peer.terminate() { requested.insert(pid) }
                    continue
                }
                if !locked || peer.isFinishedLaunching || pid < getpid() {
                    if let peerURL {
                        do { try await openCopy(at: peerURL) }
                        catch { _ = peer.activate(options: []) }
                    } else {
                        _ = peer.activate(options: [])
                    }
                    NSApplication.shared.terminate(nil)
                    return
                }
            }
            if locked && !waitingForPeer
                && retiring.allSatisfy({ kill($0, 0) == -1 && errno == ESRCH }) {
                let model = ConnectorModel()
                self.model = model
                installStatusItem(model)
                showWindow()
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        endLaunch("Another copy of Otterin Connector is still closing. Quit it from its menu-bar icon and try again.")
    }

    private func openCopy(at target: URL) async throws {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = !runningCopies.contains { $0.bundleURL?.standardizedFileURL.path == target.path }
        let app = try await NSWorkspace.shared.openApplication(at: target, configuration: configuration)
        guard app.bundleURL?.standardizedFileURL.path == target.path else {
            throw ConnectorUpdateError.invalidInstallation
        }
    }

    private func endLaunch(_ message: String) {
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Otterin Connector"
        alert.informativeText = message
        alert.runModal()
        NSApplication.shared.terminate(nil)
    }

    func showWindow() {
        guard let model else { return }
        NSApplication.shared.setActivationPolicy(.regular)
        guard window == nil else {
            window?.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
            return
        }
        let content = ConnectorView(model: model)
        let hostingController = NSHostingController(rootView: content)
        let window = NSWindow(contentViewController: hostingController)
        window.title = "Otterin Connector"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.styleMask.insert(.fullSizeContentView)
        window.setContentSize(NSSize(width: 560, height: 760))
        window.minSize = NSSize(width: 520, height: 700)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func windowWillClose(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        model?.refreshPersonalLoginItem()
        showWindow()
        return true
    }

    private func installMainMenu() {
        let application = NSApplication.shared
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Otterin Connector")
        appMenu.addItem(
            withTitle: "Quit Otterin Connector",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        ).target = application
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        func addEditItem(_ title: String, _ selector: String, _ key: String, modifiers: NSEvent.ModifierFlags = .command) {
            let item = editMenu.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
            item.target = nil
            item.keyEquivalentModifierMask = modifiers
        }
        addEditItem("Undo", "undo:", "z")
        addEditItem("Redo", "redo:", "z", modifiers: [.command, .shift])
        editMenu.addItem(.separator())
        addEditItem("Cut", "cut:", "x")
        addEditItem("Copy", "copy:", "c")
        addEditItem("Paste", "paste:", "v")
        addEditItem("Select All", "selectAll:", "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)
        application.mainMenu = mainMenu
    }

    private func installStatusItem(_ model: ConnectorModel) {
        let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = ConnectorBrand.menuBarIcon
        statusItem.button?.setAccessibilityLabel("Otterin Connector")
        let menu = NSMenu()
        let statusMenuItem = NSMenuItem(title: model.status.label, action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())
        menu.addItem(
            withTitle: "Open Otterin Connector",
            action: #selector(openConnectorWindow),
            keyEquivalent: ""
        ).target = self
        menu.addItem(.separator())
        menu.addItem(
            withTitle: "Quit Otterin Connector",
            action: #selector(quitConnector),
            keyEquivalent: "q"
        ).target = self
        statusItem.menu = menu
        self.statusItem = statusItem
        self.statusMenuItem = statusMenuItem
        statusSubscription = model.$status.sink { [weak self] status in
            self?.statusMenuItem?.title = status.label
        }
    }

    @objc private func openConnectorWindow() {
        showWindow()
    }

    @objc private func quitConnector() {
        NSApplication.shared.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        model?.stop()
    }
}

@main
private enum DevinXConnectorApplication {
    @MainActor
    static func main() {
        if CommandLine.arguments.dropFirst().first == ConnectorUpdater.helperArgument {
            var loginItem = ConnectorLoginItemTransfer()
            ConnectorUpdater.apply(
                arguments: Array(CommandLine.arguments.dropFirst(2)),
                migrateLoginItem: { try loginItem.removeSharedRegistration() },
                restoreLoginItem: { loginItem.restoreSharedRegistration() }
            )
            return
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let delegate = AppDelegate()
        application.delegate = delegate
        application.finishLaunching()
        application.run()
    }
}

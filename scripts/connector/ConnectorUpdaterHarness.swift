import Foundation

@main
struct ConnectorUpdaterHarness {
    static func main() throws {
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
}

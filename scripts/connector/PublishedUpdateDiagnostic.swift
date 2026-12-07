import Foundation

@main
struct PublishedUpdateDiagnostic {
    static func main() async {
        do {
            let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["REPRO_ROOT"]!)
            let release = try JSONDecoder().decode(ConnectorRelease.self, from: Data(contentsOf: root.appendingPathComponent("release.json")))
            let assets = try ConnectorUpdater.assets(for: release)
            print("ASSETS", assets.dmg.name, assets.dmg.size, assets.checksum.name, assets.checksum.size)
            let workspace = try ConnectorUpdater.privateDirectory(in: root)
            let checksum = try await ConnectorUpdater.download(assets.checksum, into: workspace)
            let dmg = try await ConnectorUpdater.download(assets.dmg, into: workspace)
            try ConnectorUpdater.verifyChecksum(of: dmg, sidecar: checksum)
            print("CHECKSUM PASSED")
            let staging = try ConnectorUpdater.prepare(dmg: dmg, checksum: checksum, workspace: workspace, version: "0.1.20")
            print("PREPARED", staging.path)
            ConnectorUpdater.apply(arguments: [String(Int32.max), staging.lastPathComponent, "0.1.20"])
            let installed = Bundle(url: root.appendingPathComponent("Otterin Connector.app"))
            print("FINAL VERSION", installed?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as Any)
        } catch {
            print("FAIL", String(reflecting: error))
            exit(1)
        }
    }
}

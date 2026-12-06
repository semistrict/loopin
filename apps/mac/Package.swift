// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "LoopinBrowser",
    platforms: [.macOS(.v15)],
    products: [
        .executable(name: "LoopinBrowser", targets: ["LoopinBrowser"]),
    ],
    targets: [
        // UI-free model: JSON values, storage, bridge contract decoding/routing,
        // tab ordering, address parsing, indicator state. Unit-tested.
        .target(name: "LoopinBrowserCore"),
        // The AppKit/WebKit application. Must run from the bundle that
        // scripts/bundle.sh assembles (it loads resources from Bundle.main).
        .executableTarget(
            name: "LoopinBrowser",
            dependencies: ["LoopinBrowserCore"]
        ),
        .testTarget(
            name: "LoopinBrowserCoreTests",
            dependencies: ["LoopinBrowserCore"]
        ),
    ],
    swiftLanguageModes: [.v6]
)

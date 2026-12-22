// swift-tools-version: 6.1
// herdr-voice: dictation for Herdr's Voice button: Whisper large-v3-turbo
// (WhisperKit) on the Neural Engine.
// Built by `./sync.sh voice`.
import PackageDescription

let package = Package(
    name: "herdr-voice",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(
            url: "https://github.com/argmaxinc/argmax-oss-swift.git",
            revision: "e9c583783b1e1d4e01b283b426401392f0bac47e"),
    ],
    targets: [
        .executableTarget(
            name: "herdr-voice",
            dependencies: [
                .product(name: "WhisperKit", package: "argmax-oss-swift"),
            ],
            path: "Sources",
            swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)

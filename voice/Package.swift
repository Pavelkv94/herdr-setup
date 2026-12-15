// swift-tools-version: 6.1
// herdr-voice: dictation for Herdr's Voice buttons. Both engines run on the Neural
// Engine: Parakeet V3 (FluidAudio) and Whisper large-v3-turbo (WhisperKit).
// Built by `./sync.sh voice`.
import PackageDescription

let package = Package(
    name: "herdr-voice",
    platforms: [.macOS(.v14)],
    dependencies: [
        // ASR only: no TTS / diarizer / text-normalization traits, a much smaller build.
        .package(
            url: "https://github.com/FluidInference/FluidAudio.git",
            revision: "e2097ea7cca9e1457c927d16e3aea97053f0e3b0",
            traits: []),
        .package(
            url: "https://github.com/argmaxinc/argmax-oss-swift.git",
            revision: "e9c583783b1e1d4e01b283b426401392f0bac47e"),
    ],
    targets: [
        .executableTarget(
            name: "herdr-voice",
            dependencies: [
                .product(name: "FluidAudio", package: "FluidAudio"),
                .product(name: "WhisperKit", package: "argmax-oss-swift"),
            ],
            path: "Sources",
            swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)

// swift-tools-version: 6.1
// herdr-voice: dictation for Herdr's Voice buttons (Parakeet V3 on the Neural Engine,
// or Whisper through a local whisper.cpp server). Built by `./sync.sh voice`.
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
    ],
    targets: [
        .executableTarget(
            name: "herdr-voice",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            path: "Sources",
            swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)

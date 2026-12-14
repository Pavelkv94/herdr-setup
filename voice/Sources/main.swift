// herdr-voice — dictation for Herdr's Voice buttons.
//
//   herdr-voice record parakeet|whisper   listen until `stop` (or `cancel`), print the text
//   herdr-voice stop | cancel             end the running recording
//   herdr-voice restore-clipboard [ms]    put back what the clipboard held before the paste
//   herdr-voice whisper-serve             (internal) keep whisper-server warm, quit when idle
//
// `record` exits 0 with the text on stdout (empty when nothing was said); 2 when
// cancelled, 3 when another recording runs, 4 without microphone access, 5 on an
// engine error (message on stderr). Before printing it puts the text on the
// clipboard and keeps what was there, so the mod can paste with Herdr's own
// terminal.paste and then call restore-clipboard.

import AVFoundation
import AppKit
import FluidAudio
import Foundation

// MARK: - Places

let fm = FileManager.default
let homeDir = fm.homeDirectoryForCurrentUser
let stateDir = homeDir.appendingPathComponent("Library/Caches/herdr-voice")
let recPidFile = stateDir.appendingPathComponent("rec.pid")
/// While recording: the last second of loudness, 20 slots of 50 ms, each 0–100,
/// space-separated, newest last. The Voice buttons draw it as a level meter.
let levelFile = stateDir.appendingPathComponent("level")
let levelSlots = 20
let clipFile = stateDir.appendingPathComponent("clipboard.plist")
let historyFile = stateDir.appendingPathComponent("history.jsonl")
let whisperPidFile = stateDir.appendingPathComponent("whisper.pid")
let whisperLastFile = stateDir.appendingPathComponent("whisper.last")
let whisperLog = stateDir.appendingPathComponent("whisper-server.log")

let whisperServer = ProcessInfo.processInfo.environment["HERDR_VOICE_WHISPER_SERVER"] ?? "/opt/homebrew/bin/whisper-server"
let whisperModel = ProcessInfo.processInfo.environment["HERDR_VOICE_WHISPER_MODEL"]
    ?? homeDir.appendingPathComponent("Library/Application Support/whisper.cpp/models/ggml-large-v3-turbo-q8_0.bin").path
let whisperLanguage = ProcessInfo.processInfo.environment["HERDR_VOICE_WHISPER_LANGUAGE"] ?? "ru"
let whisperPort = 18181
let whisperIdleSeconds: TimeInterval = 300   // unload the model after 5 idle minutes, like Handy
let maxRecordSeconds: TimeInterval = 570     // Herdr's exec gives up at 10 minutes

try? fm.createDirectory(at: stateDir, withIntermediateDirectories: true)

func fail(_ message: String, _ code: Int32) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

func readPid(_ url: URL) -> pid_t? {
    guard let s = try? String(contentsOf: url, encoding: .utf8),
          let pid = pid_t(s.split(separator: " ").first ?? "") else { return nil }
    return kill(pid, 0) == 0 ? pid : nil
}

func touch(_ url: URL) {
    if !fm.createFile(atPath: url.path, contents: nil) { return }
}

func mtime(_ url: URL) -> Date? {
    (try? fm.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
}

// MARK: - Microphone

final class Recorder {
    let engine = AVAudioEngine()
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    private var converter: AVAudioConverter?
    private let lock = NSLock()
    private var samples: [Float] = []
    private var callbacks = 0, inFrames = 0
    private var slotSum: Float = 0, slotCount = 0
    private var levels = [Int](repeating: 0, count: levelSlots)
    private var writer: DispatchSourceTimer?
    let debug = ProcessInfo.processInfo.environment["HERDR_VOICE_DEBUG"] != nil

    func start() throws {
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else {
            throw NSError(domain: "herdr-voice", code: 1, userInfo: [NSLocalizedDescriptionKey: "no microphone input"])
        }
        converter = AVAudioConverter(from: inFormat, to: format)
        if debug { FileHandle.standardError.write("input format: \(inFormat)\n".data(using: .utf8)!) }
        input.installTap(onBus: 0, bufferSize: 1024, format: inFormat) { [weak self] buffer, _ in
            self?.append(buffer)
        }
        engine.prepare()
        try engine.start()
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let line = self.levels.map(String.init).joined(separator: " ")
            self.lock.unlock()
            try? line.data(using: .utf8)!.write(to: levelFile, options: .atomic)
        }
        timer.resume()
        writer = timer
    }

    /// One 50 ms slot of loudness: RMS in dB, -55 dB (silence) … -10 dB (loud) → 0…100.
    private func pushLevel() {
        let rms = sqrt(slotSum / Float(max(slotCount, 1)))
        let db = 20 * log10(max(rms, 1e-6))
        levels.removeFirst()
        levels.append(Int((max(0, min(1, (db + 55) / 45)) * 100).rounded()))
        slotSum = 0
        slotCount = 0
    }

    private func append(_ buffer: AVAudioPCMBuffer) {
        guard let converter else { return }
        callbacks += 1; inFrames += Int(buffer.frameLength)
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        if debug, let error { FileHandle.standardError.write("convert: \(error)\n".data(using: .utf8)!) }
        guard error == nil, let channel = out.floatChannelData, out.frameLength > 0 else { return }
        let chunk = UnsafeBufferPointer(start: channel[0], count: Int(out.frameLength))
        lock.lock()
        samples.append(contentsOf: chunk)
        for v in chunk {
            slotSum += v * v
            slotCount += 1
            if slotCount == 800 { pushLevel() }
        }
        lock.unlock()
    }

    func stop() -> [Float] {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        writer?.cancel()
        try? fm.removeItem(at: levelFile)
        if debug {
            let rms = samples.isEmpty ? 0 : sqrt(samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count))
            FileHandle.standardError.write("callbacks \(callbacks), in frames \(inFrames), out \(samples.count), rms \(rms)\n".data(using: .utf8)!)
        }
        lock.lock()
        defer { lock.unlock() }
        return samples
    }
}

func microphoneAllowed() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return true
    case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
    default: return false
    }
}

// MARK: - Parakeet V3 (FluidAudio, Neural Engine)

func loadParakeet() async throws -> AsrManager {
    let models = try await AsrModels.downloadAndLoad(version: .v3)
    let config = ASRConfig(
        tdtConfig: TdtConfig(blankId: AsrModelVersion.v3.blankId),
        encoderHiddenSize: AsrModelVersion.v3.encoderHiddenSize)
    let manager = AsrManager(config: config)
    try await manager.loadModels(models)
    return manager
}

func parakeet(_ manager: AsrManager, _ samples: [Float]) async throws -> String {
    // No language hint: with one, v3 keeps every word in the hinted script and
    // English terms come out in Cyrillic.
    var padded = samples
    if padded.count < 16000 { padded += [Float](repeating: 0, count: 16000 - padded.count) }
    var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
    return try await manager.transcribe(padded, decoderState: &state).text
}

// MARK: - Whisper (whisper.cpp server, kept warm while used)

func whisperUp() async -> Bool {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(whisperPort)/")!)
    req.timeoutInterval = 0.5
    return (try? await URLSession.shared.data(for: req)) != nil
}

/// Starts `herdr-voice whisper-serve` in its own session, so it outlives this process.
func ensureWhisper() {
    touch(whisperLastFile)
    if readPid(whisperPidFile) != nil { return }
    guard let me = Bundle.main.executablePath else { return }
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSID))
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 1, whisperLog.path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
    posix_spawn_file_actions_adddup2(&actions, 1, 2)
    let args = [me, "whisper-serve"]
    var cargs = args.map { strdup($0) } + [nil]
    var pid: pid_t = 0
    posix_spawn(&pid, me, &actions, &attr, &cargs, environ)
    cargs.forEach { free($0) }
    posix_spawn_file_actions_destroy(&actions)
    posix_spawnattr_destroy(&attr)
}

func whisperServe() -> Never {
    if readPid(whisperPidFile) != nil { exit(0) }
    try? "\(getpid())".write(to: whisperPidFile, atomically: true, encoding: .utf8)
    touch(whisperLastFile)
    let server = Process()
    server.executableURL = URL(fileURLWithPath: whisperServer)
    server.arguments = ["-m", whisperModel, "-l", whisperLanguage, "-nt",
                        "--host", "127.0.0.1", "--port", "\(whisperPort)"]
    var env = ProcessInfo.processInfo.environment
    env["GGML_METAL_TENSOR_DISABLE"] = "1"   // whisper.cpp hangs on M5 / macOS 27 without it
    server.environment = env
    do { try server.run() } catch {
        try? fm.removeItem(at: whisperPidFile)
        fail("can't start \(whisperServer): \(error.localizedDescription)", 5)
    }
    let quit: () -> Never = {
        if server.isRunning { server.terminate(); server.waitUntilExit() }
        try? fm.removeItem(at: whisperPidFile)
        exit(0)
    }
    signal(SIGTERM, SIG_IGN)
    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    term.setEventHandler { quit() }
    term.resume()
    while true {
        Thread.sleep(forTimeInterval: 10)
        if !server.isRunning { quit() }
        let idle = Date().timeIntervalSince(mtime(whisperLastFile) ?? .distantPast)
        if idle > whisperIdleSeconds && readPid(recPidFile) == nil { quit() }
    }
}

func wav(_ samples: [Float]) -> Data {
    var data = Data()
    func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    let bytes = UInt32(samples.count * 2)
    data.append("RIFF".data(using: .ascii)!); put(36 + bytes)
    data.append("WAVEfmt ".data(using: .ascii)!); put(UInt32(16)); put(UInt16(1)); put(UInt16(1))
    put(UInt32(16000)); put(UInt32(32000)); put(UInt16(2)); put(UInt16(16))
    data.append("data".data(using: .ascii)!); put(bytes)
    for s in samples { put(Int16(max(-1, min(1, s)) * 32767)) }
    return data
}

func whisper(_ samples: [Float]) async throws -> String {
    let deadline = Date().addingTimeInterval(60)
    while !(await whisperUp()) {
        if Date() > deadline { throw NSError(domain: "herdr-voice", code: 2, userInfo: [NSLocalizedDescriptionKey: "whisper-server did not start (see \(whisperLog.path))"]) }
        if readPid(whisperPidFile) == nil { ensureWhisper() }
        try await Task.sleep(nanoseconds: 200_000_000)
    }
    let boundary = "herdr-voice-\(UUID().uuidString)"
    var body = Data()
    func field(_ name: String, _ value: String) {
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".data(using: .utf8)!)
    }
    body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.wav\"\r\nContent-Type: audio/wav\r\n\r\n".data(using: .utf8)!)
    body.append(wav(samples))
    body.append("\r\n".data(using: .utf8)!)
    field("response_format", "text")
    field("temperature", "0.0")
    body.append("--\(boundary)--\r\n".data(using: .utf8)!)
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(whisperPort)/inference")!)
    req.httpMethod = "POST"
    req.timeoutInterval = 300
    req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
    let (data, _) = try await URLSession.shared.upload(for: req, from: body)
    touch(whisperLastFile)
    return String(decoding: data, as: UTF8.self)
}

// MARK: - Clipboard

func putOnClipboard(_ text: String) {
    let pb = NSPasteboard.general
    var items: [[String: Data]] = []
    for item in pb.pasteboardItems ?? [] {
        var kept: [String: Data] = [:]
        for type in item.types { if let d = item.data(forType: type) { kept[type.rawValue] = d } }
        items.append(kept)
    }
    pb.clearContents()
    pb.setString(text, forType: .string)
    let saved: [String: Any] = ["items": items, "changeCount": pb.changeCount]
    if let data = try? PropertyListSerialization.data(fromPropertyList: saved, format: .binary, options: 0) {
        try? data.write(to: clipFile)
    }
}

func restoreClipboard(afterMs: Int) -> Never {
    if afterMs > 0 { Thread.sleep(forTimeInterval: Double(afterMs) / 1000) }
    defer { try? fm.removeItem(at: clipFile) }
    guard let data = try? Data(contentsOf: clipFile),
          let saved = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
          let items = saved["items"] as? [[String: Data]] else { exit(0) }
    let pb = NSPasteboard.general
    // Something was copied since: leave it.
    if pb.changeCount != saved["changeCount"] as? Int { try? fm.removeItem(at: clipFile); exit(0) }
    pb.clearContents()
    let restored: [NSPasteboardItem] = items.map { kept in
        let item = NSPasteboardItem()
        for (type, d) in kept { item.setData(d, forType: NSPasteboard.PasteboardType(type)) }
        return item
    }
    if !restored.isEmpty { pb.writeObjects(restored) }
    try? fm.removeItem(at: clipFile)
    exit(0)
}

// MARK: - Record

func tidy(_ raw: String) -> String {
    raw.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }.joined(separator: " ")
        .replacingOccurrences(of: "  ", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func remember(engine: String, seconds: Double, took: Double, text: String) {
    let line: [String: Any] = ["at": ISO8601DateFormatter().string(from: Date()), "engine": engine,
                               "audio_s": NSDecimalNumber(string: String(format: "%.1f", seconds)),
                               "took_s": NSDecimalNumber(string: String(format: "%.2f", took)), "text": text]
    guard var data = try? JSONSerialization.data(withJSONObject: line, options: [.withoutEscapingSlashes]) else { return }
    data.append(0x0a)
    if let h = try? FileHandle(forWritingTo: historyFile) { h.seekToEndOfFile(); h.write(data); try? h.close() }
    else { try? data.write(to: historyFile) }
}

func record(engineName: String) async -> Never {
    guard engineName == "parakeet" || engineName == "whisper" else { fail("engine: parakeet or whisper", 64) }
    if readPid(recPidFile) != nil { fail("another recording is running", 3) }
    guard await microphoneAllowed() else {
        fail("No microphone access: System Settings → Privacy & Security → Microphone → allow Herdr", 4)
    }

    // Both signals are only ever sent by `herdr-voice stop|cancel`.
    for s in [SIGUSR1, SIGUSR2, SIGTERM, SIGINT, SIGHUP] { signal(s, SIG_IGN) }
    let outcome = AsyncStream<Bool> { cont in   // true: stop and transcribe, false: cancel
        var sources: [DispatchSourceSignal] = []
        for (sig, keep) in [(SIGUSR1, true), (SIGUSR2, false), (SIGTERM, false), (SIGINT, false), (SIGHUP, false)] {
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .global())
            src.setEventHandler { cont.yield(keep) }
            src.resume()
            sources.append(src)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + maxRecordSeconds) { cont.yield(true) }
        cont.onTermination = { _ in sources.forEach { $0.cancel() } }
    }

    let recorder = Recorder()
    do { try recorder.start() } catch { fail("microphone: \(error.localizedDescription)", 5) }
    try? "\(getpid()) \(engineName)".write(to: recPidFile, atomically: true, encoding: .utf8)
    let done: (Int32) -> Never = { code in
        try? fm.removeItem(at: recPidFile)
        try? fm.removeItem(at: levelFile)
        exit(code)
    }

    // Get the engine ready while the person speaks.
    var parakeetLoad: Task<AsrManager, Error>?
    if engineName == "parakeet" { parakeetLoad = Task { try await loadParakeet() } } else { ensureWhisper() }

    var keep = true
    for await k in outcome { keep = k; break }
    let samples = recorder.stop()
    if !keep { done(2) }

    let seconds = Double(samples.count) / 16000
    let started = Date()
    var text = ""
    if seconds >= 0.3 {
        do {
            if let parakeetLoad { text = try await parakeet(try await parakeetLoad.value, samples) }
            else { text = try await whisper(samples) }
        } catch {
            try? fm.removeItem(at: recPidFile)
            fail("\(engineName): \(error.localizedDescription)", 5)
        }
    }
    text = tidy(text)
    remember(engine: engineName, seconds: seconds, took: Date().timeIntervalSince(started), text: text)
    if !text.isEmpty { putOnClipboard(text) }
    print(text)
    done(0)
}

func signalRecording(_ sig: Int32) -> Never {
    guard let pid = readPid(recPidFile) else { fail("not recording", 1) }
    kill(pid, sig)
    exit(0)
}

// MARK: - Main

let argv = CommandLine.arguments
switch argv.count > 1 ? argv[1] : "" {
case "record": await record(engineName: argv.count > 2 ? argv[2] : "parakeet")
case "stop": signalRecording(SIGUSR1)
case "cancel": signalRecording(SIGUSR2)
case "restore-clipboard": restoreClipboard(afterMs: argv.count > 2 ? Int(argv[2]) ?? 0 : 0)
case "whisper-serve": whisperServe()
case "warm":   // load Parakeet once so its first dictation doesn't compile the model
    do { _ = try await loadParakeet(); exit(0) } catch { fail("parakeet: \(error.localizedDescription)", 5) }
default:
    fail("usage: herdr-voice record parakeet|whisper | stop | cancel | restore-clipboard [ms] | warm", 64)
}

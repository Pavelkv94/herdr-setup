// HerdrVideo: the Files panel's video player (play.py builds it into an .app and opens it).
// A borderless panel over everything, full-screen apps included, centered on the screen,
// at most 80% of it, with macOS's own controls. Esc or q closes it, space pauses.
// Formats AVFoundation can't play (mkv, webm, avi, ...) go to ffplay, started from here:
// a GUI app's child gets a window, a background process's (Herdr's exec) doesn't.
import AppKit
import AVKit
import AVFoundation

final class Panel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var panel: Panel?
  var player: AVPlayer?
  var child: Process?

  func applicationDidFinishLaunching(_ n: Notification) {
    let args = CommandLine.arguments
    guard args.count > 1 else { NSApp.terminate(nil); return }
    let url = URL(fileURLWithPath: args[1])
    let asset = AVURLAsset(url: url)
    guard asset.isPlayable, let track = asset.tracks(withMediaType: .video).first else { return ffplay(url) }
    let raw = track.naturalSize.applying(track.preferredTransform)
    let size = CGSize(width: abs(raw.width), height: abs(raw.height))
    let screen = NSScreen.main ?? NSScreen.screens[0]
    let vf = screen.visibleFrame
    let k = min(1, 0.8 * vf.width / max(size.width, 1), 0.8 * vf.height / max(size.height, 1))
    let w = max(320, size.width * k), h = max(180, size.height * k)
    let rect = NSRect(x: vf.midX - w / 2, y: vf.midY - h / 2, width: w, height: h)

    let p = Panel(contentRect: rect, styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
    p.level = .floating
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = true
    p.isMovableByWindowBackground = true
    p.title = url.lastPathComponent
    p.delegate = self
    p.contentAspectRatio = size

    let view = AVPlayerView(frame: NSRect(origin: .zero, size: rect.size))
    view.controlsStyle = .floating
    view.showsFullScreenToggleButton = true
    view.wantsLayer = true
    view.layer?.cornerRadius = 12
    view.layer?.masksToBounds = true
    view.layer?.backgroundColor = NSColor.black.cgColor
    let pl = AVPlayer(url: url)
    view.player = pl
    p.contentView = view

    let close = NSButton(image: NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Close")!, target: self, action: #selector(quit))
    close.isBordered = false
    close.contentTintColor = NSColor.white.withAlphaComponent(0.85)
    close.toolTip = "Закрыть (Esc)"
    close.frame = NSRect(x: 10, y: rect.height - 34, width: 24, height: 24)
    close.autoresizingMask = [.maxXMargin, .minYMargin]
    view.addSubview(close)

    NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
      if e.keyCode == 53 || e.charactersIgnoringModifiers == "q" { self?.quit(); return nil }
      if e.charactersIgnoringModifiers == " " { if pl.rate == 0 { pl.play() } else { pl.pause() }; return nil }
      return e
    }
    panel = p; player = pl
    p.makeKeyAndOrderFront(nil)
    p.makeFirstResponder(view)
    NSApp.activate(ignoringOtherApps: true)
    pl.play()
  }

  func ffplay(_ url: URL) {
    let bin = ["/opt/homebrew/bin/ffplay", "/usr/local/bin/ffplay"].first { FileManager.default.isExecutableFile(atPath: $0) }
    guard let bin else { NSApp.terminate(nil); return }
    let pr = Process()
    pr.executableURL = URL(fileURLWithPath: bin)
    pr.arguments = ["-loglevel", "error", "-alwaysontop", "-autoexit", "-window_title", url.lastPathComponent, url.path]
    pr.terminationHandler = { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
    do { try pr.run(); child = pr } catch { NSApp.terminate(nil) }
  }

  @objc func quit() { player?.pause(); NSApp.terminate(nil) }
  func windowWillClose(_ n: Notification) { quit() }
  func applicationWillTerminate(_ n: Notification) { child?.terminate() }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = App()
app.delegate = delegate
app.run()

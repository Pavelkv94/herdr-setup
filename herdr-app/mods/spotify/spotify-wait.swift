// herdr-spotify-wait: waits for Spotify's own "playback changed" broadcast (play, pause, a new
// track, seek) and exits at once, so the Spotify card can read the new state without polling.
// Prints the player state Spotify sent ("Playing", "Paused", "Stopped"), or nothing.
// Exit 0: it changed. Exit 1: nothing within the timeout (seconds, argument 1, default 50).
// Built by the spotify mod (main.js) into ~/.local/bin; reads nothing and sends nothing.
import Foundation

let timeout = Double(CommandLine.arguments.dropFirst().first ?? "") ?? 50
let center = DistributedNotificationCenter.default()
let observer = center.addObserver(forName: Notification.Name("com.spotify.client.PlaybackStateChanged"),
                                  object: nil, queue: .main) { note in
  print(note.userInfo?["Player State"] as? String ?? "")
  fflush(stdout)
  exit(0)
}
RunLoop.main.run(until: Date(timeIntervalSinceNow: timeout))
center.removeObserver(observer)
exit(1)

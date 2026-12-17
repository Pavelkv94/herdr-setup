// Cmd-click on a video link in a terminal (an agent's "▶ watch the video", a path):
// plays it over the screen with the Files panel's player (play.py) instead of
// Herdr's file preview, which can't show video. Remote files pass to the usual opener.
import { exec, appHome, notify } from "herdr";

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path || source.machine) return "pass";
  try {
    const r = await exec("python3", ["-I", `${appHome()}/mods/files-md/play.py`, link.path], { timeout: 25_000 });
    if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
    return "handled";
  } catch (e) {
    notify({ title: "Не удалось открыть видео", body: String(e?.message ?? e).slice(0, 200), level: "error" });
    return "pass";
  }
}

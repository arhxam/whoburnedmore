import { spawn } from "node:child_process";
import { browserOpenCommand, isOpenableUrl } from "./api.js";

interface BrowserSession {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
}

// A remote terminal can be interactive enough for device sign-in without
// having a desktop. Check the session, so graphical VMs still work normally.
function hasDesktop({ platform, env, isTTY }: BrowserSession): boolean {
  if (!isTTY || env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (env.CI && !/^(0|false)$/i.test(env.CI)) return false;
  if (env.BROWSER?.trim().toLowerCase() === "none") return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

/** Best effort only. Callers always print the URL and check the origin of web links. */
export function openBrowser(
  url: string,
  session: BrowserSession = {
    platform: process.platform,
    env: process.env,
    isTTY: Boolean(process.stdout.isTTY),
  },
): boolean {
  if (!hasDesktop(session) || !isOpenableUrl(url)) return false;
  const [cmd, args] = browserOpenCommand(session.platform, url);
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    // A missing opener (e.g. xdg-open on a minimal VM) emits an asynchronous
    // error even after unref(). Never let it abort sign-in or a completed sync.
    child.on("error", () => {});
    child.unref();
    return child.pid !== undefined;
  } catch {
    return false;
  }
}

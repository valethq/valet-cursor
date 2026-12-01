import type { SettingsTone } from "@valethq/sdk";

export async function cliAuthStatus(command: string[]): Promise<{ text: string; tone: SettingsTone }> {
  const unavailable = { text: "Cursor CLI sign-in status unavailable", tone: "normal" as const };
  if (command.at(-1) !== "acp") return unavailable;
  try {
    const proc = Bun.spawn([...command.slice(0, -1), "status", "--format", "json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => proc.kill(), 5_000);
    try {
      const result = (await new Response(proc.stdout).json()) as { isAuthenticated?: unknown } | null;
      const exit = await proc.exited;
      if (result?.isAuthenticated === true && exit === 0)
        return { text: "Cursor CLI signed in", tone: "good" };
      if (result?.isAuthenticated === false)
        return { text: "Cursor CLI signed out. Run cursor-agent login.", tone: "critical" };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // A missing binary or an unsupported status command doesn't tell us whether the CLI is signed in.
  }
  return unavailable;
}

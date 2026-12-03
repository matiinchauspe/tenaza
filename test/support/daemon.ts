import path from "node:path";
import { readDaemonToken } from "../../src/daemonlink";

const CLI_ENTRY = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

export interface DaemonHandle {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  token: string;
  home: string;
  url: string;
  startupOutput: string;
  /** Kill the process and wait for it to actually exit (bounded — never hangs the suite). */
  stop(): Promise<void>;
}

const STARTUP_LINE = /tenaza: serving on http:\/\/127\.0\.0\.1:(\d+)\/\n/;

async function readStartupLine(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<{ port: number; output: string }> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  /**
   * `tenaza ui` never closes stdout, so an undrained pipe fills its OS buffer and blocks the
   * child's next write, hanging teardown. A closure, because Bun's reader type and
   * `node:stream/web`'s, which a typed parameter would resolve to, do not assign to each other.
   */
  const drainForever = async (): Promise<void> => {
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done } = await reader.read();
        if (done) return;
      }
    } catch {
      // The process exited or the pipe closed — nothing left to drain.
    }
  };

  const result = await Promise.race([
    (async () => {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the Daemon closed stdout before reporting its listening URL");
        buffer += decoder.decode(value, { stream: true });
        const match = buffer.match(STARTUP_LINE);
        if (match) {
          return { port: Number(match[1]), output: buffer };
        }
      }
    })(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for the Daemon's startup line")), timeoutMs),
    ),
  ]);

  void drainForever();
  return result;
}

/**
 * Spawn `tenaza ui` as a real, separate process — ticket 07's own black-box
 * seam ("driving `tenaza ui --port 0` ... over HTTP"). Unlike
 * `test/support/cli.ts`'s `runCli`, this NEVER awaits `proc.exited` — the
 * Daemon is long-lived by design (it only stops on Ctrl-C/SIGINT, or here,
 * `stop()`), so waiting for exit would hang every test that uses it.
 */
export async function spawnDaemon(
  args: string[],
  options: { home: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<DaemonHandle> {
  const proc = Bun.spawn(["bun", "run", CLI_ENTRY, "ui", ...args], {
    env: { ...process.env, TENAZA_HOME: options.home, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const { port, output } = await readStartupLine(proc.stdout, options.timeoutMs ?? 5000);
    const token = readDaemonToken(options.home);
    if (!token) throw new Error("the Daemon printed its startup line but left no token file");
    return {
      proc,
      port,
      token,
      home: options.home,
      url: `http://127.0.0.1:${port}/auth?token=${token}`,
      startupOutput: output,
      async stop() {
        await stopDaemon(proc);
      },
    };
  } catch (error) {
    // Never leak a half-started process when startup itself fails.
    await stopDaemon(proc);
    throw error;
  }
}

async function stopDaemon(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    // already gone
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    await proc.exited;
  }
}

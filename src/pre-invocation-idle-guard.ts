import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateIdleWakeupGuard,
  type PreInvocationPayload,
} from "./utils/idle-wakeup-guard.js";

const MAX_STDIN_BYTES = 256 * 1024;

async function readStdin(timeoutMs = 1000): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const endsWithCloseBrace = (buf: Buffer): boolean => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i]!;
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
        return b === 0x7d;
      }
      return false;
    };

    const hasCompleteJsonObject = (): boolean => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text) as unknown;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        // Return immediately once a complete JSON object arrives instead of waiting
        // the full timeout when a host keeps stdin open without EOF.
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
        (process.stdin as { unref: () => void }).unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}

function writeAndExit(payload: string): void {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(payload, done);
  } catch {
    done();
  }
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }

    let payload: PreInvocationPayload;
    try {
      payload = JSON.parse(raw) as PreInvocationPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }

    const decision = evaluateIdleWakeupGuard(payload, {
      env: process.env,
      platform: process.platform,
    });
    writeAndExit(`${JSON.stringify(decision)}\n`);
  } catch {
    writeAndExit("{}\n");
  }
}

function shouldAutoRunMain(): boolean {
  let selfPath: string;
  try {
    selfPath = path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
  const base = path.basename(selfPath).toLowerCase();
  if (
    base !== "pre-invocation-idle-guard.mjs" &&
    base !== "pre-invocation-idle-guard.ts"
  ) {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) return true; // Loaded via hooks.json `node -e "... import(pathToFileURL(s).href) ..."`
  try {
    if (path.resolve(entry) === selfPath) return true;
    return fs.realpathSync(entry) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (shouldAutoRunMain()) {
  void main();
}

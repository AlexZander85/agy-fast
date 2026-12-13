const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_BEGIN_TAIL_RE = /^-----BEGIN [A-Z0-9 -]*$/;
const MAX_CARRY = 96;
const REDACTED = "[REDACTED_PRIVATE_KEY]";

export interface PemStreamFilter {
  push(chunk: string): string;
  flush(): string;
  redactedCount(): number;
}

function detachCarry(s: string): string {
  return s.length === 0 ? "" : Buffer.from(s, "utf16le").toString("utf16le");
}

function findPartialBeginOffset(buf: string): number {
  let idx = buf.indexOf("-", Math.max(0, buf.length - MAX_CARRY));
  while (idx !== -1) {
    const tail = buf.slice(idx);
    if (
      PEM_BEGIN_PREFIX.startsWith(tail) ||
      (tail.startsWith(PEM_BEGIN_PREFIX) && PEM_BEGIN_TAIL_RE.test(tail))
    ) {
      return idx;
    }
    idx = buf.indexOf("-", idx + 1);
  }
  return buf.length;
}

export function createPemStreamFilter(): PemStreamFilter {
  let inKey = false;
  let carry = "";
  let redacted = 0;

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      let buf = carry ? carry + chunk : chunk;
      carry = "";
      let out = "";

      while (buf.length > 0) {
        if (inKey) {
          const end = PEM_END_RE.exec(buf);
          if (!end) {
            carry = detachCarry(buf.length > MAX_CARRY ? buf.slice(-MAX_CARRY) : buf);
            break;
          }
          inKey = false;
          buf = buf.slice(end.index + end[0].length);
          continue;
        }
        const beg = PEM_BEGIN_RE.exec(buf);
        if (!beg) {
          const splitAt = findPartialBeginOffset(buf);
          if (splitAt > 0) out += buf.slice(0, splitAt);
          if (splitAt < buf.length) carry = detachCarry(buf.slice(splitAt));
          break;
        }
        if (beg.index > 0) out += buf.slice(0, beg.index);
        out += REDACTED;
        redacted += 1;
        inKey = true;
        buf = buf.slice(beg.index + beg[0].length);
      }
      return out;
    },
    flush(): string {
      const rest = inKey ? "" : carry;
      inKey = false;
      carry = "";
      return rest;
    },
    redactedCount(): number {
      return redacted;
    },
  };
}

export function scrubPemPrivateKeys(text: string): string {
  if (!text || !text.includes("PRIVATE KEY")) return text;
  const f = createPemStreamFilter();
  return f.push(text) + f.flush();
}

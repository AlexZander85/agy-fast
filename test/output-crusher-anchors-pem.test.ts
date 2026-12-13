import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runChecks } from "../src/tools/run-checks.js";
import {
  ZERO_ERROR_CLAUSE_RE,
  compactFailureWithErrorAnchors,
} from "../src/utils/failure-anchors.js";
import { tryCrushStructuredJson } from "../src/utils/json-crusher.js";
import {
  formatCompactCommandOutputWithMeta,
  prepareCompactCommandOutput,
  renderPreparedCompactCommandOutput,
} from "../src/utils/output-filter.js";
import {
  createPemStreamFilter,
  scrubPemPrivateKeys,
} from "../src/utils/output-pem-filter.js";

const nodeBin = JSON.stringify(process.execPath);

describe("output-pem-filter", () => {
  it("redacts single-chunk PEM private keys of multiple algorithms and leaves benign text untouched", () => {
    const rsaKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEASECRET_RSA_BODY_LINE_1",
      "SECRET_RSA_BODY_LINE_2",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const ecKey = [
      "-----BEGIN EC PRIVATE KEY-----",
      "MHcCAQEEISECRET_EC_BODY",
      "-----END EC PRIVATE KEY-----",
    ].join("\n");
    const input = `prefix\n${rsaKey}\nmiddle\n${ecKey}\nsuffix`;

    const filter = createPemStreamFilter();
    const out = filter.push(input) + filter.flush();

    assert.equal(filter.redactedCount(), 2);
    assert.equal(
      out,
      "prefix\n[REDACTED_PRIVATE_KEY]\nmiddle\n[REDACTED_PRIVATE_KEY]\nsuffix",
    );
    assert.doesNotMatch(out, /SECRET_RSA_BODY|SECRET_EC_BODY/);

    const benign = [
      "-----BEGIN CERTIFICATE-----",
      "PUBLIC_CERT_DATA",
      "-----END CERTIFICATE-----",
      "ordinary log line with --- dashes",
    ].join("\n");
    assert.equal(scrubPemPrivateKeys(benign), benign);
  });

  it("handles arbitrary chunk boundary splits across BEGIN and END markers (including 1-char streaming)", () => {
    const payload = [
      "header log line",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAASECRET_PAYLOAD_1234567890",
      "MORE_SECRET_LINES_HERE",
      "-----END OPENSSH PRIVATE KEY-----",
      "footer log line",
    ].join("\n");

    // Strategic splits right inside BEGIN and END markers
    const chunks = [
      payload.slice(0, 22), // splits "-----BEG"
      payload.slice(22, 46), // finishes "IN OPENSSH PRIVATE KEY-----"
      payload.slice(46, 128), // splits "-----END OPEN"
      payload.slice(128),
    ];
    const f1 = createPemStreamFilter();
    const out1 = chunks.map((c) => f1.push(c)).join("") + f1.flush();
    assert.equal(f1.redactedCount(), 1);
    assert.equal(out1, "header log line\n[REDACTED_PRIVATE_KEY]\nfooter log line");
    assert.doesNotMatch(out1, /SECRET_PAYLOAD|MORE_SECRET/);

    // 1-character streaming stress test
    const f2 = createPemStreamFilter();
    let out2 = "";
    for (const ch of payload) {
      out2 += f2.push(ch);
    }
    out2 += f2.flush();
    assert.equal(f2.redactedCount(), 1);
    assert.equal(out2, "header log line\n[REDACTED_PRIVATE_KEY]\nfooter log line");
  });

  it("discards truncated key body when END marker never arrives", () => {
    const truncated = [
      "before key",
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
      "SUPER_SECRET_TRUNCATED_KEY_BODY_LINE_1",
      "SUPER_SECRET_TRUNCATED_KEY_BODY_LINE_2",
    ].join("\n");

    const filter = createPemStreamFilter();
    const out = filter.push(truncated.slice(0, 30)) + filter.push(truncated.slice(30)) + filter.flush();

    assert.equal(filter.redactedCount(), 1);
    assert.equal(out, "before key\n[REDACTED_PRIVATE_KEY]");
    assert.doesNotMatch(out, /SUPER_SECRET_TRUNCATED/);
    assert.equal(scrubPemPrivateKeys(truncated), "before key\n[REDACTED_PRIVATE_KEY]");
  });
});

describe("failure-anchors", () => {
  it("ignores benign zero-error clauses and rescues buried TypeError / TS2345 at line 400 of an 800-line log", () => {
    assert.match("0 errors", ZERO_ERROR_CLAUSE_RE);
    assert.match("0 failed", ZERO_ERROR_CLAUSE_RE);
    assert.match("error-free", ZERO_ERROR_CLAUSE_RE);
    assert.match("no errors found", ZERO_ERROR_CLAUSE_RE);

    const lines: string[] = [];
    for (let i = 0; i < 800; i++) {
      if (i === 5) lines.push("lint summary: 0 errors, 0 failed");
      else if (i === 12) lines.push("schema check: error-free compilation");
      else if (i === 20) lines.push("audit: no errors found in workspace");
      else if (i === 398) lines.push("context-before-1: resolving user session");
      else if (i === 399) lines.push("context-before-2: calling parseToken()");
      else if (i === 400) lines.push("TypeError: BURIED_MID_LOG_ROOT_CAUSE cannot read 'id' of undefined");
      else if (i === 401) lines.push("    at parseToken (src/auth.ts:42:13)");
      else if (i === 402) lines.push("    at verifySession (src/session.ts:88:7)");
      else if (i === 403) lines.push("    at handleRequest (src/server.ts:19:5)");
      else if (i === 799) lines.push("FINAL_PROCESS_SUMMARY: exited with exit code 1");
      else lines.push(`neutral log line ${i} ${"x".repeat(45)}`);
    }

    const log = lines.join("\n");
    const maxBytes = 1200;
    const res = compactFailureWithErrorAnchors(log, maxBytes);

    assert.equal(res.anchored, true);
    assert.equal(res.anchorCount, 2);
    assert.ok(
      Buffer.byteLength(res.text, "utf8") <= maxBytes,
      `Expected <= ${maxBytes} bytes, got ${Buffer.byteLength(res.text, "utf8")}`,
    );
    assert.match(res.text, /TypeError: BURIED_MID_LOG_ROOT_CAUSE/);
    assert.match(res.text, /at parseToken \(src\/auth\.ts:42:13\)/);
    assert.match(res.text, /FINAL_PROCESS_SUMMARY/);
    assert.doesNotMatch(res.text, /lint summary: 0 errors/);
    assert.doesNotMatch(res.text, /error-free compilation/);
    assert.doesNotMatch(res.text, /no errors found/);

    // Also verify buried error TS2345 with tight multi-byte UTF-8 budget
    const tsLines = Array.from({ length: 600 }, (_, i) => {
      if (i === 300) {
        return "src/api.ts(77,12): error TS2345: Argument of type 'number' is not assignable — 错误详情";
      }
      if (i === 301) return "  77 |   sendPayload(123);";
      return `build step ${i} 进度信息 ${"y".repeat(30)}`;
    });
    const tsRes = compactFailureWithErrorAnchors(tsLines.join("\n"), 600);
    assert.equal(tsRes.anchored, true);
    assert.equal(tsRes.anchorCount, 1);
    assert.ok(Buffer.byteLength(tsRes.text, "utf8") <= 600);
    assert.match(tsRes.text, /error TS2345/);
    assert.match(tsRes.text, /sendPayload\(123\)/);
  });

  it("handles logs with no anchors and logs with real zero-indexed entity failures", () => {
    const noAnchorLog = Array.from(
      { length: 120 },
      (_, i) => `step ${i}: 0 errors, 0 failed, error-free, no errors found`,
    ).join("\n");
    const noAnchorRes = compactFailureWithErrorAnchors(noAnchorLog, 400);
    assert.equal(noAnchorRes.anchored, false);
    assert.equal(noAnchorRes.anchorCount, 0);
    assert.ok(Buffer.byteLength(noAnchorRes.text, "utf8") <= 400);

    const workerZeroLog = [
      ...Array.from({ length: 100 }, (_, i) => `info line ${i} ${"z".repeat(40)}`),
      "Worker 0 failed: exit code 1",
      ...Array.from({ length: 100 }, (_, i) => `cleanup line ${i} ${"w".repeat(40)}`),
    ].join("\n");
    const workerRes = compactFailureWithErrorAnchors(workerZeroLog, 500);
    assert.equal(workerRes.anchored, true);
    assert.match(workerRes.text, /Worker 0 failed: exit code 1/);
    assert.ok(Buffer.byteLength(workerRes.text, "utf8") <= 500);
  });
});

describe("json-crusher", () => {
  it("crushes a 200-item JSON array within maxBytes while preserving schema, head, tail, and buried 500 anomaly", () => {
    const items = Array.from({ length: 200 }, (_, i) =>
      i === 137
        ? {
            id: i,
            endpoint: "/api/orders",
            status: 500,
            ok: false,
            error: "DB_CONN_RESET",
            note: "failed checkout request",
          }
        : {
            id: i,
            endpoint: `/api/items/${i}`,
            status: 200,
            ok: true,
            error: "0 errors",
            note: `ok payload padding ${"a".repeat(30)}`,
          },
    );
    const raw = JSON.stringify(items);
    const maxBytes = 1400;
    const res = tryCrushStructuredJson(raw, maxBytes);

    assert.equal(res.crushed, true);
    assert.equal(res.kind, "json");
    assert.equal(res.totalItems, 200);
    assert.equal(res.anomalyCount, 1);
    assert.ok(
      Buffer.byteLength(res.text, "utf8") <= maxBytes,
      `Expected <= ${maxBytes} bytes, got ${Buffer.byteLength(res.text, "utf8")}`,
    );

    const parsed = JSON.parse(res.text);
    assert.equal(parsed._crushed, true);
    assert.equal(parsed.kind, "json");
    assert.equal(parsed.totalItems, 200);
    assert.ok(parsed.schema && typeof parsed.schema === "object");
    assert.equal(parsed.schema.status, "number");
    assert.ok(Array.isArray(parsed.head) && parsed.head.length >= 1);
    assert.ok(Array.isArray(parsed.tail) && parsed.tail.length >= 1);
    assert.equal(parsed.anomalies.length, 1);
    assert.equal(parsed.anomalies[0].index, 137);
    assert.match(parsed.anomalies[0].reason, /status=500/);
    assert.match(parsed.anomalies[0].reason, /ok=false/);
    assert.equal(parsed.anomalies[0].item.error, "DB_CONN_RESET");
    assert.ok(parsed.omittedItems > 180);
  });

  it("crushes JSONL streams with unexpected null anomalies on mostly-non-null fields and leaves small JSON untouched", () => {
    const smallJson = JSON.stringify([{ id: 1, ok: true }]);
    assert.deepEqual(tryCrushStructuredJson(smallJson, 2000), { crushed: false });

    const nonJson = "plain text log\n".repeat(300);
    assert.deepEqual(tryCrushStructuredJson(nonJson, 500), { crushed: false });

    const records = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        seq: i,
        userId: i === 23 ? null : `user_${i}`,
        level: "info",
        msg: `processed event ${i} ${"m".repeat(40)}`,
      }),
    );
    const jsonl = records.join("\n");
    const maxBytes = 1200;
    const res = tryCrushStructuredJson(jsonl, maxBytes);

    assert.equal(res.crushed, true);
    assert.equal(res.kind, "jsonl");
    assert.equal(res.totalItems, 40);
    assert.equal(res.anomalyCount, 1);
    assert.ok(Buffer.byteLength(res.text, "utf8") <= maxBytes);

    const parsed = JSON.parse(res.text);
    assert.equal(parsed._crushed, true);
    assert.equal(parsed.kind, "jsonl");
    assert.equal(parsed.schema.userId, "string|null(1)");
    assert.equal(parsed.anomalies.length, 1);
    assert.equal(parsed.anomalies[0].index, 23);
    assert.equal(parsed.anomalies[0].reason, "null:userId");
    assert.equal(parsed.anomalies[0].item.userId, null);
  });

  it("crushes dominant array property inside a top-level JSON object with nested depth <= 3 anomaly", () => {
    const envelope = {
      meta: { total: 60 },
      results: Array.from({ length: 60 }, (_, i) => ({
        id: i,
        http: { response: { status: i === 33 ? 503 : 200 } },
        detail: `record detail ${"d".repeat(40)}`,
      })),
    };
    const res = tryCrushStructuredJson(JSON.stringify(envelope), 1100);
    assert.equal(res.crushed, true);
    assert.equal(res.kind, "json");
    assert.equal(res.totalItems, 60);
    assert.equal(res.anomalyCount, 1);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.field, "results");
    assert.equal(parsed.anomalies[0].index, 33);
    assert.match(parsed.anomalies[0].reason, /http\.response\.status=503/);
  });
});

describe("output-filter & runChecks end-to-end integration", () => {
  it("redacts PEM private keys, crushes oversized JSON anomalies, and rescues mid-log failures via prepareCompactCommandOutput", () => {
    // 1. PEM redaction in prepareCompactCommandOutput
    const pemPrepared = prepareCompactCommandOutput({
      stdout: "ok\n-----BEGIN PRIVATE KEY-----\nLEAKED_KEY_MATERIAL\n-----END PRIVATE KEY-----\ndone",
      stderr: "",
      exitCode: 1,
      timedOut: false,
    });
    assert.match(pemPrepared.bodyText, /\[REDACTED_PRIVATE_KEY\]/);
    assert.doesNotMatch(pemPrepared.bodyText, /LEAKED_KEY_MATERIAL/);

    // 2. Oversized JSON anomaly crushing via prepareCompactCommandOutput + renderPreparedCompactCommandOutput
    const bigArray = JSON.stringify(
      Array.from({ length: 150 }, (_, i) => ({
        id: i,
        status: i === 91 ? 502 : 200,
        ok: i !== 91,
        msg: `entry_${i}_${"p".repeat(30)}`,
      })),
    );
    const jsonFailMeta = formatCompactCommandOutputWithMeta({
      stdout: bigArray,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 1300,
    });
    assert.equal(jsonFailMeta.truncated, true);
    assert.ok(jsonFailMeta.text.length <= 1300);
    const parsedFail = JSON.parse(jsonFailMeta.text);
    assert.equal(parsedFail._crushed, true);
    assert.equal(parsedFail.anomalies[0].index, 91);

    const jsonPassPrepared = prepareCompactCommandOutput({
      stdout: bigArray,
      stderr: "",
      exitCode: 0,
      timedOut: false,
    });
    const jsonPassMeta = renderPreparedCompactCommandOutput(jsonPassPrepared, 1300);
    assert.equal(jsonPassMeta.truncated, true);
    const parsedPass = JSON.parse(jsonPassMeta.text);
    assert.equal(parsedPass._crushed, true);
    assert.equal(parsedPass.anomalies[0].index, 91);

    // 3. Mid-log failure rescue (UnhandledPromiseRejection buried at line 400 with benign error-free noise)
    const midLog = Array.from({ length: 800 }, (_, i) => {
      if (i === 10) return "precheck: error-free, 0 errors, 0 failed";
      if (i === 400) return "UnhandledPromiseRejection: MID_LOG_CRASH_TOKEN";
      if (i === 401) return "    at workerLoop (src/worker.ts:104:9)";
      if (i === 799) return "runner finished with non-zero status";
      return `tick ${i} ${"n".repeat(40)}`;
    }).join("\n");
    const midMeta = formatCompactCommandOutputWithMeta({
      stdout: midLog,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 1100,
    });
    assert.equal(midMeta.truncated, true);
    assert.ok(midMeta.text.length <= 1100);
    assert.match(midMeta.text, /UnhandledPromiseRejection: MID_LOG_CRASH_TOKEN/);
    assert.doesNotMatch(midMeta.text, /precheck: error-free/);
  });

  it("applies PEM scrubbing, JSON anomaly crushing, and mid-log failure rescue end-to-end in runChecks", async () => {
    const pemScript = [
      "console.error('-----BEGIN RSA PRIVATE KEY-----');",
      "console.error('VERY_SECRET_' + 'RUN_CHECKS_KEY_DATA');",
      "console.error('-----END RSA PRIVATE KEY-----');",
      "console.error('TypeError: PEM_TEST_FAILURE');",
      "process.exitCode = 1;",
    ].join(" ");

    const jsonScript = [
      "const arr = Array.from({ length: 160 }, (_, i) => ({",
      "  id: i,",
      "  status: i === 88 ? 500 : 200,",
      "  ok: i !== 88,",
      "  payload: 'v'.repeat(35),",
      "}));",
      "console.log(JSON.stringify(arr));",
      "process.exitCode = 1;",
    ].join(" ");

    const midFailScript = [
      "console.error('check: 0 errors, error-free');",
      "for (let i = 0; i < 300; i++) console.error('step ' + i + ' ' + 'a'.repeat(40));",
      "console.error('TypeError: RUN_CHECKS_BURIED_400_CRASH');",
      "console.error('    at coreFn (src/core.ts:55:3)');",
      "for (let i = 0; i < 300; i++) console.error('after ' + i + ' ' + 'b'.repeat(40));",
      "console.error('exited with non-zero status');",
      "process.exitCode = 1;",
    ].join(" ");

    const res = await runChecks({
      maxChars: 3600,
      commands: [
        { name: "pem-fail", command: `${nodeBin} -e ${JSON.stringify(pemScript)}` },
        { name: "json-fail", command: `${nodeBin} -e ${JSON.stringify(jsonScript)}` },
        { name: "mid-fail", command: `${nodeBin} -e ${JSON.stringify(midFailScript)}` },
      ],
    });

    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 3600);
    assert.match(res.text, /\[REDACTED_PRIVATE_KEY\]/);
    assert.doesNotMatch(res.text, /VERY_SECRET_RUN_CHECKS_KEY_DATA/);
    assert.match(res.text, /"_crushed":true/);
    assert.match(res.text, /"index":88/);
    assert.match(res.text, /status=500/);
    assert.match(res.text, /RUN_CHECKS_BURIED_400_CRASH/);
    assert.match(res.text, /src\/core\.ts:55:3/);
  });
});

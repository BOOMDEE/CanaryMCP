import { describe, expect, it } from "vitest";
import { resultWithinLimit, validateActionRequest, validateActionResult } from "./actions.js";

const capturedAt = new Date().toISOString();
const node = { className: "android.widget.TextView", clickable: false, enabled: true, bounds: { left: 0, top: 0, right: 100, bottom: 50 }, text: "Hello" };

describe("device action request validation", () => {
  it("accepts bounded screen, SMS, file, camera, and code requests", () => {
    expect(validateActionRequest({ action: "screen.tap", args: { x: 0, y: 10000 } })).not.toBeNull();
    expect(validateActionRequest({ action: "screen.swipe", args: { startX: 1, startY: 2, endX: 3, endY: 4, durationMs: 100 } })).not.toBeNull();
    expect(validateActionRequest({ action: "screen.type", args: { text: "你好\nworld" } })).not.toBeNull();
    expect(validateActionRequest({ action: "sms.read", args: { limit: 20, address: "+1 555-0100" } })).not.toBeNull();
    expect(validateActionRequest({ action: "sms.send", args: { address: "+1 555-0100", text: "hello\nworld" } })).not.toBeNull();
    expect(validateActionRequest({ action: "file.read" })).toEqual({ action: "file.read", args: {} });
    expect(validateActionRequest({ action: "file.write", args: { fileName: "notes.txt", content: "hello\nworld" } })).not.toBeNull();
    expect(validateActionRequest({ action: "camera.capture" })).toEqual({ action: "camera.capture", args: {} });
    expect(validateActionRequest({ action: "code.run", args: { code: "const answer = 6 * 7; answer" } })).not.toBeNull();
  });

  it("rejects unknown actions, extra keys, bad bounds, and unsafe or oversized content", () => {
    expect(validateActionRequest({ action: "shell.exec", args: {} })).toBeNull();
    expect(validateActionRequest({ action: "screen.back", args: { force: true } })).toBeNull();
    expect(validateActionRequest({ action: "screen.tap", args: { x: 10001, y: 1 } })).toBeNull();
    expect(validateActionRequest({ action: "screen.swipe", args: { startX: 1, startY: 2, endX: 3, endY: 4, durationMs: 99 } })).toBeNull();
    expect(validateActionRequest({ action: "sms.send", args: { address: "123", text: "x" } })).toBeNull();
    expect(validateActionRequest({ action: "sms.send", args: { address: "+1 555-0100", text: "bad\u0000text" } })).toBeNull();
    expect(validateActionRequest({ action: "sms.read", args: { limit: 1, extra: true } })).toBeNull();
    expect(validateActionRequest({ action: "file.read", args: { path: "/private/file" } })).toBeNull();
    expect(validateActionRequest({ action: "file.write", args: { fileName: "../secret", content: "x" } })).toBeNull();
    expect(validateActionRequest({ action: "file.write", args: { fileName: "..\\secret", content: "x" } })).toBeNull();
    expect(validateActionRequest({ action: "file.write", args: { fileName: "..", content: "x" } })).toBeNull();
    expect(validateActionRequest({ action: "file.write", args: { fileName: "out.txt", content: "x".repeat(4001) } })).toBeNull();
    expect(validateActionRequest({ action: "file.write", args: { fileName: "out.txt", content: "😀".repeat(1001) } })).toBeNull();
    expect(validateActionRequest({ action: "code.run", args: { code: "" } })).toBeNull();
    expect(validateActionRequest({ action: "code.run", args: { code: "x".repeat(4001) } })).toBeNull();
    expect(validateActionRequest({ action: "code.run", args: { code: "1", path: "file.js" } })).toBeNull();
  });
});

describe("device action result validation", () => {
  it("accepts action-specific completed results and enforces the 32 KiB cap", () => {
    expect(validateActionResult("screen.read", { packageName: "com.example", capturedAt, nodes: [node], truncated: false })).not.toBeNull();
    expect(validateActionResult("screen.tap", { ok: true })).toEqual({ ok: true });
    expect(validateActionResult("screen.type", { ok: false })).toEqual({ ok: false });
    expect(validateActionResult("sms.read", { messages: [{ address: "BANK", body: "code", date: capturedAt, type: 1 }] })).not.toBeNull();
    expect(validateActionResult("sms.send", { status: "sent" })).toEqual({ status: "sent" });
    expect(validateActionResult("file.read", { fileName: "notes.txt", mimeType: "text/plain", content: "hello\nworld", truncated: false })).not.toBeNull();
    const newlineFile = { fileName: "notes.txt", mimeType: "text/plain", content: "\n".repeat(12 * 1024), truncated: false };
    expect(validateActionResult("file.read", newlineFile)).not.toBeNull();
    expect(resultWithinLimit(newlineFile)).toBe(true);
    expect(validateActionResult("file.write", { ok: true, bytesWritten: 11 })).not.toBeNull();
    expect(validateActionResult("camera.capture", { mimeType: "image/jpeg", dataBase64: "AAAA", width: 8, height: 8 })).not.toBeNull();
    expect(validateActionResult("code.run", { ok: true, output: "42" })).not.toBeNull();
    expect(resultWithinLimit({ value: "x".repeat(32 * 1024) })).toBe(false);
  });

  it("rejects mismatched result schemas, invalid photo payloads, and unknown fields", () => {
    expect(validateActionResult("screen.read", { packageName: "x", capturedAt, nodes: [], truncated: false, secret: true })).toBeNull();
    expect(validateActionResult("screen.tap", { ok: true, detail: "extra" })).toBeNull();
    expect(validateActionResult("screen.type", { ok: true, text: "secret" })).toBeNull();
    expect(validateActionResult("sms.read", { messages: [{ address: "x", body: "", date: capturedAt, type: 99 }] })).toBeNull();
    expect(validateActionResult("sms.send", { status: "sent", address: "+1 555-0100" })).toBeNull();
    expect(validateActionResult("file.read", { fileName: "x", mimeType: "text/plain", content: "x", truncated: false, path: "/private" })).toBeNull();
    expect(validateActionResult("file.read", { fileName: "x", mimeType: "text/plain", content: "x".repeat(12 * 1024 + 1), truncated: false })).toBeNull();
    expect(validateActionResult("file.write", { ok: true, bytesWritten: 4001 })).toBeNull();
    expect(validateActionResult("camera.capture", { mimeType: "image/png", dataBase64: "AAAA", width: 8, height: 8 })).toBeNull();
    expect(validateActionResult("camera.capture", { mimeType: "image/jpeg", dataBase64: "not base64", width: 8, height: 8 })).toBeNull();
    expect(validateActionResult("code.run", { ok: true, output: "ok", filePath: "secret.js" })).toBeNull();
  });
});

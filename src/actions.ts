import { validateAccessibilityNode } from "./validation.js";

export const ACTIONS = [
  "screen.read",
  "screen.tap",
  "screen.swipe",
  "screen.back",
  "screen.home",
  "screen.type",
  "sms.read",
  "sms.send",
  "file.read",
  "file.write",
  "camera.capture",
  "code.run",
] as const;
export type DeviceAction = (typeof ACTIONS)[number];
export type ActionRequest = { action: DeviceAction; args: Record<string, unknown> };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function int(value: unknown, min: number, max: number): boolean {
  return Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
}
function safeText(value: unknown, min: number, max: number, allowNewline = false): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) &&
    (allowNewline || !/[\r\n]/u.test(value));
}
function safeUtf8Text(value: unknown, maxBytes: number, allowNewline = false): value is string {
  return typeof value === "string" && safeText(value, 0, maxBytes, allowNewline) &&
    new TextEncoder().encode(value).byteLength <= maxBytes;
}
function safeFileName(value: unknown): value is string {
  return safeText(value, 1, 80) && value !== "." && value !== ".." && !/[\\/]/u.test(value);
}
function validAddress(value: unknown): value is string {
  return typeof value === "string" && value.length >= 5 && value.length <= 40 && /^[0-9+().\- #*]+$/u.test(value);
}

export function validateActionRequest(value: unknown): ActionRequest | null {
  if (!object(value) || !only(value, ["action", "args"]) || typeof value.action !== "string" || !(ACTIONS as readonly string[]).includes(value.action)) return null;
  const action = value.action as DeviceAction;
  const args = value.args === undefined ? {} : value.args;
  if (!object(args)) return null;
  switch (action) {
    case "screen.read": case "screen.back": case "screen.home":
      return only(args, []) ? { action, args } : null;
    case "screen.tap":
      return only(args, ["x", "y"]) && int(args.x, 0, 10000) && int(args.y, 0, 10000) ? { action, args } : null;
    case "screen.swipe":
      return only(args, ["startX", "startY", "endX", "endY", "durationMs"]) &&
        [args.startX, args.startY, args.endX, args.endY].every((v) => int(v, 0, 10000)) && int(args.durationMs, 100, 1500) ? { action, args } : null;
    case "screen.type":
      return only(args, ["text"]) && safeText(args.text, 1, 500, true) ? { action, args } : null;
    case "sms.read":
      return only(args, ["limit", "address"]) && int(args.limit, 1, 20) && (args.address === undefined || safeText(args.address, 0, 40, false)) ? { action, args } : null;
    case "sms.send":
      return only(args, ["address", "text"]) && validAddress(args.address) && safeText(args.text, 1, 1600, true) ? { action, args } : null;
    case "file.read": case "camera.capture":
      return only(args, []) ? { action, args } : null;
    case "file.write":
      return only(args, ["fileName", "content"]) && safeFileName(args.fileName) && safeUtf8Text(args.content, 4000, true)
        ? { action, args } : null;
    case "code.run":
      return only(args, ["code"]) && safeUtf8Text(args.code, 4000, true) && args.code.length > 0
        ? { action, args } : null;
  }
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}
function validSmsMessage(value: unknown): boolean {
  if (!object(value) || !only(value, ["address", "body", "date", "type"])) return false;
  return safeText(value.address, 1, 40, false) && safeText(value.body, 0, 1600, true) && timestamp(value.date) && int(value.type, 1, 6);
}

export function validateActionResult(action: DeviceAction, value: unknown): Record<string, unknown> | null {
  if (!object(value)) return null;
  if (action === "screen.read") {
    if (!only(value, ["packageName", "capturedAt", "nodes", "truncated"]) || typeof value.packageName !== "string" || value.packageName.length > 200 ||
      !timestamp(value.capturedAt) || !Array.isArray(value.nodes) || value.nodes.length > 100 || !value.nodes.every(validateAccessibilityNode) || typeof value.truncated !== "boolean") return null;
    return value;
  }
  if (["screen.tap", "screen.swipe", "screen.back", "screen.home", "screen.type"].includes(action)) {
    return only(value, ["ok"]) && typeof value.ok === "boolean" ? value : null;
  }
  if (action === "sms.read") {
    return only(value, ["messages"]) && Array.isArray(value.messages) && value.messages.length <= 20 && value.messages.every(validSmsMessage) ? value : null;
  }
  if (action === "sms.send") {
    return only(value, ["status"]) && (value.status === "sent" || value.status === "failed") ? value : null;
  }
  if (action === "file.read") {
    return only(value, ["fileName", "mimeType", "content", "truncated"]) &&
      safeText(value.fileName, 1, 255) && safeText(value.mimeType, 0, 120) &&
      safeUtf8Text(value.content, 12 * 1024, true) && typeof value.truncated === "boolean" ? value : null;
  }
  if (action === "file.write") {
    return only(value, ["ok", "bytesWritten"]) && typeof value.ok === "boolean" && int(value.bytesWritten, 0, 4000) ? value : null;
  }
  if (action === "camera.capture") {
    return only(value, ["mimeType", "dataBase64", "width", "height"]) && value.mimeType === "image/jpeg" &&
      typeof value.dataBase64 === "string" && value.dataBase64.length <= 28_000 && value.dataBase64.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/u.test(value.dataBase64) && int(value.width, 1, 4096) && int(value.height, 1, 4096) ? value : null;
  }
  if (action === "code.run") {
    return only(value, ["ok", "output"]) && typeof value.ok === "boolean" && safeUtf8Text(value.output, 4000, true) ? value : null;
  }
  return null;
}

export function resultWithinLimit(value: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= 32 * 1024; } catch { return false; }
}

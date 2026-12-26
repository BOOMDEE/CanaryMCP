import { describe, expect, it } from "vitest";
import { validateActionRequest, validateActionResult } from "./actions.js";

describe("screen capture and gesture validation", () => {
  it("accepts bounded gesture points and asset metadata only", () => {
    expect(validateActionRequest({ action: "screen.gesture", args: { points: [{ x: 1, y: 2, tMs: 0 }, { x: 3, y: 4, tMs: 2000 }] } })).not.toBeNull();
    const assetId = "e42bf71b-6a71-46da-9ea9-2107e955b84b";
    expect(validateActionResult("screen.capture", { assetId, uri: `r2://canary-mcp-screenshots/${assetId}`, mimeType: "image/jpeg", width: 1080, height: 1920, sizeBytes: 100 })).not.toBeNull();
  });
  it("rejects malformed gesture timing and client object keys/base64", () => {
    expect(validateActionRequest({ action: "screen.gesture", args: { points: [{ x: 1, y: 2, tMs: 1 }, { x: 3, y: 4, tMs: 1 }] } })).toBeNull();
    expect(validateActionRequest({ action: "screen.gesture", args: { points: [{ x: 1, y: 2, tMs: 0 }] } })).toBeNull();
    expect(validateActionResult("screen.capture", { assetId: "e42bf71b-6a71-46da-9ea9-2107e955b84b", uri: "https://public.example/x", mimeType: "image/jpeg", width: 1, height: 1, size: 1, dataBase64: "AAAA" })).toBeNull();
  });
  it("accepts only known screen-tree diagnostics", () => {
    const capturedAt = new Date().toISOString();
    const result = { packageName: "unknown", capturedAt, nodes: [], truncated: false, error: "active_window_unavailable" };
    expect(validateActionResult("screen.read", result)).not.toBeNull();
    expect(validateActionResult("screen.read", { ...result, error: "arbitrary_private_text" })).toBeNull();
  });
});

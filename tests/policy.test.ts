import { describe, expect, it } from "vitest";
import { CallApproval, TargetPolicy, createHttpAuthenticator, redactRequestSecrets, safeUrlLabel } from "../src/policy.js";

describe("target policy", () => {
  it("allows an explicitly configured internal service and its path prefix", () => {
    const policy = new TargetPolicy("https://inventory.internal:8443/api");
    const target = policy.check("https://inventory.internal:8443/api/items");
    expect(target.pathname).toBe("/api/items");
    expect(() => policy.check("https://finance.internal/api/items")).toThrow("allowed targets");
  });

  it("omits query strings and fragments from source labels", () => {
    expect(safeUrlLabel("https://docs.example.com/openapi?version=2#info")).toBe("https://docs.example.com/openapi");
  });
});

describe("HTTP client authentication", () => {
  it("maps configured bearer credentials to separate principals", () => {
    const authenticate = createHttpAuthenticator('{"alice":"alice-token","bob":"bob-token"}');
    expect(authenticate("Bearer alice-token")).toBe("alice");
    expect(authenticate("bearer bob-token")).toBe("bob");
    expect(authenticate(undefined)).toBeUndefined();
  });
});

describe("request confirmations", () => {
  it("issues a confirmation for one unchanged request and consumes it once", () => {
    const approvals = new CallApproval();
    const id = approvals.issue({ method: "GET", url: "https://api.example.com/items" });
    expect(approvals.consume(id, { method: "GET", url: "https://api.example.com/items" })).toBe(true);
    expect(approvals.consume(id, { method: "GET", url: "https://api.example.com/items" })).toBe(false);
  });

  it("expires a preview after one minute", () => {
    const approvals = new CallApproval();
    const details = { method: "GET" };
    const id = approvals.issue(details, 0);
    expect(approvals.consume(id, details, 60_001)).toBe(false);
  });
});

it("redacts multiple credential values from one string", () => {
  const text = redactRequestSecrets('Token a.(b) and session example-cookie', {
    authorization: "Bearer a.(b)",
    cookie: "session=example-cookie",
  });
  expect(text).toBe("Token [redacted] and session [redacted]");
});

import { describe, expect, it } from "vitest";
import { startCallback } from "../../../../src/modules/social/setup/callback.js";
import { get } from "node:http";

describe("local OAuth callback", () => {
  it("rejects foreign hosts and paths without consuming the valid callback", async () => {
    const session = await startCallback("expected", { timeoutMs: 2_000 });
    const pending = session.wait();
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      get(`${session.redirectUri}?state=expected&code=secret`, { headers: { host: "evil.test" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    expect(wrongHost).toBe(400);
    expect((await fetch(session.redirectUri.replace("/callback", "/other"))).status).toBe(404);
    const response = await fetch(`${session.redirectUri}?state=expected&code=valid`);
    expect(await pending).toBe("valid");
    expect(await response.text()).not.toContain("valid");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("rejects ambiguous duplicate state and code parameters", async () => {
    for (const query of ["state=expected&state=forged&code=secret", "state=expected&code=one&code=two"]) {
      const session = await startCallback("expected", { timeoutMs: 2_000 });
      const pending = expect(session.wait()).rejects.toThrow();
      expect((await fetch(`${session.redirectUri}?${query}`)).status).toBe(400);
      await pending;
    }
  });

  it("rejects incomplete TLS and non-TLS aliases", async () => {
    await expect(startCallback("state", { hostname: "threads.test" })).rejects.toThrow(/TLS/);
    await expect(startCallback("state", { tlsCert: "missing" })).rejects.toThrow(/HTTPS/);
  });
});

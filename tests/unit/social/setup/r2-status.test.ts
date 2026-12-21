import { describe, expect, it } from "vitest";
import { R2_SECRET_ACCESS_KEY, R2_SECRET_ACCESS_KEY_ID } from "../../../../src/modules/social/media/r2/index.js";
import { setupR2 } from "../../../../src/modules/social/setup/r2.js";
import { showStatus } from "../../../../src/modules/social/setup/status.js";
import type { SetupDeps } from "../../../../src/modules/social/setup/types.js";
import { ACCESS_KEY, BUCKET, ENDPOINT, FakeS3, SECRET } from "../r2/fake-s3.js";
import { NOW, capture, expectNoSecrets, fileStore, scripted, socialSecrets } from "./helpers.js";

async function r2Run(answers: string[], s3: FakeS3) {
  const files = await fileStore();
  const script = scripted(answers);
  const output = capture();
  const deps: SetupDeps = { fetch: s3.fetch as SetupDeps["fetch"], prompt: script.prompt, openBrowser: async () => undefined, clock: { now: () => NOW }, secrets: files.store, out: output.out };
  return { files, script, output, deps };
}

describe("social-setup r2", () => {
  it("checks the store, saves both keys, reminds about the lifecycle rule", async () => {
    const { files, script, output, deps } = await r2Run([ENDPOINT, BUCKET, ACCESS_KEY, SECRET], new FakeS3(() => NOW));
    await setupR2(deps);
    expect(await socialSecrets(files.path)).toEqual({ [R2_SECRET_ACCESS_KEY_ID]: ACCESS_KEY, [R2_SECRET_ACCESS_KEY]: SECRET });
    expect(script.asked.map((a) => a.hidden)).toEqual([false, false, true, true]);
    expect(output.text()).toMatch(/1 день/);
    expect(output.text()).toContain(`"bucket": "${BUCKET}"`);
    expectNoSecrets(output.text(), [ACCESS_KEY, SECRET]);
  });

  it("wrong keys: prints the fixed code, cause and fix, and does not save by default", async () => {
    const { files, output, deps } = await r2Run([ENDPOINT, BUCKET, ACCESS_KEY, "wrong-secret-wrong-secret-0000", "н"], new FakeS3(() => NOW));
    await expect(setupR2(deps)).rejects.toThrow(/не працює/);
    expect(output.text()).toContain("SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID");
    expect(output.text()).toMatch(/Причина: .*ключі/);
    expect(output.text()).toMatch(/Що робити:/);
    expect(await files.store.names()).toEqual([]);
    expectNoSecrets(output.text(), ["wrong-secret-wrong-secret-0000", ACCESS_KEY]);
  });

  it("a missing bucket gives the bucket code; saving anyway is possible on request", async () => {
    const s3 = new FakeS3(() => NOW);
    s3.bucketExists = false;
    const { files, output, deps } = await r2Run([ENDPOINT, BUCKET, ACCESS_KEY, SECRET, "т"], s3);
    await expect(setupR2(deps)).rejects.toThrow();
    expect(output.text()).toContain("SOCIAL_MEDIA_STORE_BUCKET_MISSING");
    expect(await files.store.names()).toHaveLength(2);
  });

  it("rejects a bad endpoint", async () => {
    const { deps } = await r2Run(["http://example.com", "x", "y"], new FakeS3(() => NOW));
    await expect(setupR2(deps)).rejects.toThrow(/Забагато/);
  });
});

describe("social-setup status", () => {
  it("lists secret names and gaps, never values, and shows days left", async () => {
    const { store } = await fileStore({ modules: { social: {
      main_bot_token: "TOKEN-VALUE-1", main_channel: "@chan", th_access_token: "TH-VALUE-2", th_user_id: "1",
      th_token_issued_at: String(NOW), th_token_expires_at: String(NOW + 10 * 86_400_000), r2_access_key_id: "R2-VALUE-3",
    } } });
    const output = capture();
    await showStatus({
      fetch: async () => { throw new Error("no network"); }, prompt: async () => "", openBrowser: async () => undefined, clock: { now: () => NOW },
      secrets: store, out: output.out,
      knownAccounts: [{ id: "main", network: "telegram" }, { id: "th", network: "threads" }, { id: "li", network: "linkedin" }],
    });
    const text = output.text();
    expect(text).toContain("є       main_bot_token");
    expect(text).toContain("немає   main_reader_session (необов'язково)");
    expect(text).toContain("НЕМАЄ   li_access_token");
    expect(text).toContain("social-setup linkedin li");
    expect(text).toContain("Доступ дійсний ще 10 дн.");
    expect(text).toContain("немає r2_secret_access_key");
    expectNoSecrets(text, ["TOKEN-VALUE-1", "TH-VALUE-2", "R2-VALUE-3"]);
  });

  it("without a config it infers accounts from secret names", async () => {
    const { store } = await fileStore({ modules: { social: { chan_bot_token: "x" } } });
    const output = capture();
    await showStatus({ fetch: async () => { throw new Error("x"); }, prompt: async () => "", openBrowser: async () => undefined, clock: { now: () => NOW }, secrets: store, out: output.out });
    expect(output.text()).toContain("Обліковий запис chan (telegram)");
  });

  it("gives renewal and missing-network steps without claiming live readiness", async () => {
    const { store } = await fileStore({ modules: { social: {
      li_access_token: "FAKE-PRIVATE", li_person_id: "fake-person", li_expires_at: String(NOW + 7 * 86_400_000),
    } } });
    const output = capture();
    await showStatus({ fetch: async () => { throw new Error("must remain offline"); }, prompt: async () => "", openBrowser: async () => undefined,
      clock: { now: () => NOW }, secrets: store, out: output.out, knownAccounts: [{ id: "li", network: "linkedin" }] });
    expect(output.text()).toContain("Поновіть доступ: social-setup linkedin li");
    expect(output.text()).toContain("threads: не налаштовано");
    expect(output.text()).toContain("telegram: не налаштовано");
    expect(output.text()).toContain("не перевірка доступу");
    expect(output.text()).not.toContain("Усе потрібне на місці");
    expectNoSecrets(output.text(), ["FAKE-PRIVATE", "fake-person"]);
  });
});

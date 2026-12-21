import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGramJsReader } from "../../../../src/modules/social/connectors/telegram/reader.js";

const gram = vi.hoisted(() => ({
  constructed: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), setLogLevel: vi.fn(),
  getMe: vi.fn(), getEntity: vi.fn(), getDialogs: vi.fn(), getMessages: vi.fn(),
}));

vi.mock("telegram", () => ({
  sessions: { StringSession: class {} },
  TelegramClient: class {
    constructor(...args: unknown[]) { gram.constructed(...args); }
    connect = gram.connect;
    disconnect = gram.disconnect;
    setLogLevel = gram.setLogLevel;
    getMe = gram.getMe;
    getEntity = gram.getEntity;
    getDialogs = gram.getDialogs;
    getMessages = gram.getMessages;
  },
}));

const credentials = { apiId: 1234, apiHash: "fixture-hash", session: "fixture-session" };
const channel = { id: 1234567890n, broadcast: true, left: false };

beforeEach(() => {
  vi.resetAllMocks();
  gram.connect.mockResolvedValue(true);
  gram.disconnect.mockResolvedValue(undefined);
  gram.getMe.mockResolvedValue({ id: 123n, bot: false });
  gram.getEntity.mockResolvedValue(channel);
  gram.getDialogs.mockResolvedValue([]);
  gram.getMessages.mockResolvedValue([]);
});

describe("Telegram GramJS adapter", () => {
  it("reads optional follower count from the authenticated channel without requesting post/admin statistics", async () => {
    gram.getEntity.mockResolvedValue({ ...channel, participantsCount: 1234 });
    const reader = createGramJsReader(credentials, "-1001234567890");
    expect(await reader.readFollowers!()).toBe(1234);
    expect(gram.getMe).toHaveBeenCalledTimes(1);
    expect(gram.getEntity).toHaveBeenCalledTimes(1);
    expect(gram.getMessages).not.toHaveBeenCalled();
    expect(gram.getDialogs).not.toHaveBeenCalled();
    await reader.close();
  });

  it("does not substitute zero when the channel omits followers", async () => {
    const reader = createGramJsReader(credentials, "-1001234567890");
    expect(await reader.readFollowers!()).toBeUndefined();
    await reader.close();
  });

  it("authenticates a user, verifies a broadcast channel and maps counters without any send API", async () => {
    gram.getMessages.mockResolvedValue([
      { className: "Message", id: 2, date: 10, message: "caption", groupedId: 44n, views: 6, forwards: 2,
        reactions: { results: [{ count: 3 }, { count: 4 }] }, replies: { comments: true, replies: 5 },
        media: { className: "MessageMediaDocument", document: { size: 50n, attributes: [{ className: "DocumentAttributeVideo", duration: 7 }] } } },
      { className: "MessageService", id: 1, date: 9 },
    ]);
    const reader = createGramJsReader(credentials, "-1001234567890");
    const posts = await reader.fetchPage({ limit: 50, beforeDate: 10_000 });
    expect(posts).toEqual([
      { messageId: 2, date: 10_000, text: "caption", groupId: "44", views: 6, forwards: 2, reactions: 7, comments: 5,
        media: [{ kind: "video", durationSeconds: 7, bytes: 50 }] },
      { messageId: 1, date: 9000, text: "", service: true, media: [] },
    ]);
    expect(gram.getMe).toHaveBeenCalledTimes(1);
    expect(gram.getMessages).toHaveBeenCalledWith(channel, { limit: 50, waitTime: 0, offsetDate: 11 });
    expect(gram.constructed.mock.calls[0]?.[3]).toMatchObject({
      requestRetries: 1, connectionRetries: 1, floodSleepThreshold: 0, autoReconnect: false,
    });
    await reader.close();
    expect(gram.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([{ id: 123n, bot: true }, { id: 123n, deleted: true }, null])("refuses a non-user or invalid reader session %#", async (me) => {
    gram.getMe.mockResolvedValue(me);
    const reader = createGramJsReader(credentials, "@test_channel");
    await expect(reader.fetchPage({ limit: 50 })).rejects.toMatchObject({ kind: "session_lost" });
    expect(gram.getEntity).not.toHaveBeenCalled();
    expect(gram.getMessages).not.toHaveBeenCalled();
    await reader.close();
    expect(gram.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...channel, left: true }, { ...channel, broadcast: false, megagroup: true }, { ...channel, id: 999n },
  ])("rejects inaccessible or wrong channel identity %#", async (entity) => {
    gram.getEntity.mockResolvedValue(entity);
    const reader = createGramJsReader(credentials, "-1001234567890");
    await expect(reader.fetchPage({ limit: 50 })).rejects.toMatchObject({ kind: "not_member" });
    expect(gram.getMessages).not.toHaveBeenCalled();
    await reader.close();
  });

  it("does not turn a numeric-channel flood error into another dialog request", async () => {
    gram.getEntity.mockRejectedValue({ errorMessage: "FLOOD_WAIT_45", seconds: 45 });
    const reader = createGramJsReader(credentials, "-1001234567890");
    await expect(reader.check()).rejects.toMatchObject({ kind: "flood_wait", retryAfterSeconds: 45 });
    expect(gram.getDialogs).not.toHaveBeenCalled();
    expect(gram.getEntity).toHaveBeenCalledTimes(1);
    await reader.close();
  });

  it("fills a missing numeric access-hash cache once", async () => {
    gram.getEntity.mockRejectedValueOnce(new Error("Could not find the input entity for PeerChannel"));
    const reader = createGramJsReader(credentials, "-1001234567890");
    await reader.check();
    expect(gram.getDialogs).toHaveBeenCalledWith({ limit: 100 });
    expect(gram.getEntity).toHaveBeenCalledTimes(2);
    await reader.close();
  });

  it("disconnects a partially connected client and redacts transport failures", async () => {
    gram.connect.mockRejectedValue(new Error("NETWORK fixture-session"));
    const reader = createGramJsReader(credentials, "-1001234567890");
    await expect(reader.check()).rejects.toMatchObject({ kind: "network", message: "TELEGRAM_READER_NETWORK" });
    await reader.close();
    expect(gram.disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not resume authentication after a timed-out connection is closed", async () => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const connection = new Promise<void>((resolve) => { finish = resolve; });
    gram.connect.mockImplementation(() => { started(); return connection; });
    const reader = createGramJsReader(credentials, "-1001234567890");
    const checking = reader.check();
    await entered;
    await reader.close();
    finish();
    await expect(checking).rejects.toMatchObject({ kind: "network" });
    expect(gram.getMe).not.toHaveBeenCalled();
    expect(gram.getEntity).not.toHaveBeenCalled();
    expect(gram.disconnect).toHaveBeenCalledTimes(2);
  });
});

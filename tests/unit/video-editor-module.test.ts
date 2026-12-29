import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbilityCall, ModuleChatBridge, ModuleDefinition } from "../../src/modules/contract.js";
import { createModuleHost } from "../../src/modules/host.js";
import type { RecordingsApi, TranscribeMediaRequest } from "../../src/modules/recordings/api.js";
import { createCapCut } from "../../src/modules/video-editor/connectors/capcut/index.js";
import { speechWithoutWords } from "../../src/modules/video-editor/gaps.js";
import { module as videoEditor } from "../../src/modules/video-editor/index.js";
import { pipelineDirectory } from "../../src/modules/video-editor/pipeline.js";
import { entry, fakeCore, fakeLoader, fakeModule } from "../fixtures/modules/index.js";

const tool = (name: string) => [`/opt/homebrew/bin/${name}`, `/usr/bin/${name}`].find((path) => existsSync(path)) ?? name;
const FFMPEG = tool("ffmpeg");
const FFPROBE = tool("ffprobe");
const python = (() => { try { execFileSync("python3", ["-c", ""]); return true; } catch { return false; } })();
const tools = existsSync(FFMPEG) && existsSync(FFPROBE) && python;

let tmp: string;
let workspace: string;
let projects: string;
beforeEach(() => {
  tmp = resolve(".cache", `video-editor-${randomUUID()}`);
  workspace = join(tmp, "workspace");
  projects = join(tmp, "capcut");
  for (const folder of [join(tmp, "data"), workspace, projects]) mkdirSync(folder, { recursive: true });
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const BIG_ID = "7677683393504477713";
const text = (path: string) => readFileSync(path, "utf8");
const project = (name = "Talk") => join(projects, name);
const draftOf = (name?: string) => JSON.parse(text(join(project(name), "draft_info.json"))) as {
  duration: number; tracks: { type: string; segments: { material_id: string; source_timerange: { start: number; duration: number }; target_timerange: { start: number; duration: number } }[] }[];
};

interface Clip { media?: string; from?: number; seconds?: number; speed?: number; photo?: boolean }
/** A project as CapCut writes it: clips back to back, numbers JavaScript cannot hold, CapCut's own `.bak`. */
function makeProject(options: { name?: string; clips?: Clip[]; extraTrack?: string } = {}): void {
  const folder = project(options.name);
  mkdirSync(join(folder, "Timelines", "T1"), { recursive: true });
  const us = (seconds: number) => Math.round(seconds * 1_000_000);
  let at = 0;
  const clips = (options.clips ?? [{}]).map(({ media = "", from = 0, seconds = 14, speed = 1, photo = false }, index) => {
    const segment = `{"id":"S${index}","material_id":"V${index}","volume":0.5,"clip":{"scale":{"x":1.0,"y":1.0}},"extra_material_refs":["E${index}","T${index}"],` +
      `"source_timerange":{"start":${us(from)},"duration":${us(seconds * speed)}},"target_timerange":{"start":${us(at)},"duration":${us(seconds)}}}`;
    at += seconds;
    return { segment, material: `{"id":"V${index}","type":"${photo ? "photo" : "video"}","duration":${us(from + seconds * speed)},"path":${JSON.stringify(media)}}` };
  });
  const draft = `{"cloud_id":${BIG_ID},"fps":30.0,"duration":${us(at)},"tracks":[{"type":"video","flag":0,"segments":[${clips.map((clip) => clip.segment)}]}` +
    `${options.extraTrack ?? ""}],"materials":{"videos":[${clips.map((clip) => clip.material)}],"transitions":[{"id":"T0"}]}}`;
  writeFileSync(join(folder, "draft_info.json"), draft);
  writeFileSync(join(folder, "draft_info.json.bak"), draft.replaceAll("V0", "OLD"));
  writeFileSync(join(folder, "Timelines", "T1", "draft_info.json"), draft);
  writeFileSync(join(folder, "draft_meta_info.json"), `{"tm_duration":${us(at)},"tm_draft_cloud_entry_id":${BIG_ID}}`);
}
const segmentTrack = (type: string) => `,{"type":"${type}","segments":[{"id":"A","material_id":"M","source_timerange":{"start":0,"duration":5},"target_timerange":{"start":0,"duration":5}}]}`;

describe("CapCut connector", () => {
  const capcut = () => createCapCut({ projects, runner: async () => { throw new Error("CapCut is not running"); } });
  const ranges = [{ from: 1, to: 3 }, { from: 5, to: 6.5 }];
  const pieces = () => draftOf().tracks[0]!.segments.map(({ material_id, source_timerange, target_timerange }) =>
    [material_id, source_timerange.start / 1e6, source_timerange.duration / 1e6, target_timerange.start / 1e6, target_timerange.duration / 1e6]);

  it("replaces the timeline with the ranges and keeps every other byte of the project", async () => {
    makeProject();
    const before = text(join(project(), "draft_info.json"));
    expect(await capcut().write("Talk", ranges)).toEqual({ clips: 2, durationSeconds: 3.5 });
    const after = text(join(project(), "draft_info.json"));
    expect(after).toContain(`"cloud_id":${BIG_ID},"fps":30.0,`);
    expect(after).toContain(`"volume":0.5,"clip":{"scale":{"x":1.0,"y":1.0}}`);
    expect(pieces()).toEqual([["V0", 1, 2, 0, 2], ["V0", 5, 1.5, 2, 1.5]]);
    expect(text(join(project(), "Timelines", "T1", "draft_info.json"))).toBe(after);
    expect(text(join(project(), "draft_meta_info.json"))).toBe(`{"tm_duration":3500000,"tm_draft_cloud_entry_id":${BIG_ID}}`);
    expect(text(join(project(), "densemble-original.json"))).toBe(before);
    expect(readdirSync(project()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("cuts across trimmed and sped-up clips, taking each piece from its own file", async () => {
    makeProject({ clips: [{ from: 10, seconds: 4 }, { from: 2, seconds: 3, speed: 2 }, { seconds: 5, photo: true }] });
    expect(await capcut().open("Talk")).toMatchObject([{ at: 0, from: 10, speed: 1 }, { at: 4, from: 2, speed: 2, length: 3 }, { at: 7, still: true }]);
    await capcut().write("Talk", [{ from: 1, to: 2 }, { from: 3, to: 5 }, { from: 6.5, to: 8 }]);
    expect(pieces()).toEqual([["V0", 11, 1, 0, 1], ["V0", 13, 1, 1, 1], ["V1", 2, 2, 2, 1], ["V1", 7, 1, 3, 0.5], ["V2", 0, 1, 3.5, 1]]);
    // The transition after the first clip stays only on the piece that reaches the join.
    const refs = (draftOf().tracks[0]!.segments as unknown as { extra_material_refs: string[] }[]).map((segment) => segment.extra_material_refs.includes("T0"));
    expect(refs).toEqual([false, true, false, false, false]);
  });

  it("cuts again from the timeline before our cut, never from CapCut's own .bak, also after CapCut moved edges to frames", async () => {
    makeProject();
    await capcut().write("Talk", ranges);
    const saved = draftOf();
    for (const segment of saved.tracks[0]!.segments) segment.source_timerange.start += 16_000;
    writeFileSync(join(project(), "draft_info.json"), JSON.stringify(saved));
    expect(await capcut().open("Talk")).toMatchObject([{ at: 0, length: 14 }]);
    await capcut().write("Talk", [{ from: 0, to: 14 }]);
    expect(pieces()).toEqual([["V0", 0, 14, 0, 14]]);
  });

  it("works with what the owner made of the cut, and keeps the earlier original", async () => {
    makeProject();
    const before = text(join(project(), "draft_info.json"));
    await capcut().write("Talk", ranges);
    const edited = draftOf();
    edited.tracks[0]!.segments.pop();
    writeFileSync(join(project(), "draft_info.json"), JSON.stringify(edited));
    expect(await capcut().open("Talk")).toMatchObject([{ from: 1, length: 2 }]);
    await capcut().write("Talk", [{ from: 0.5, to: 2 }]);
    expect(pieces()).toEqual([["V0", 1.5, 1.5, 0, 1.5]]);
    const earlier = readdirSync(project()).find((name) => /^densemble-original-\d+\.json$/.test(name))!;
    expect(text(join(project(), earlier))).toBe(before);
    expect(JSON.parse(text(join(project(), "densemble-original.json")))).toEqual(edited);
  });

  it("refuses music, titles, an empty or unreadable timeline and unknown names, changing nothing", async () => {
    for (const type of ["audio", "text", "video"]) {
      makeProject({ extraTrack: segmentTrack(type) });
      const before = text(join(project(), "draft_info.json"));
      await expect(capcut().write("Talk", ranges)).rejects.toMatchObject({ code: "VIDEO_EDITOR_PROJECT_TRACKS" });
      expect(text(join(project(), "draft_info.json"))).toBe(before);
    }
    makeProject({ clips: [] });
    await expect(capcut().open("Talk")).rejects.toMatchObject({ code: "VIDEO_EDITOR_PROJECT_EMPTY" });
    writeFileSync(join(project(), "draft_info.json"), "encrypted");
    await expect(capcut().open("Talk")).rejects.toMatchObject({ code: "VIDEO_EDITOR_PROJECT_INVALID" });
    for (const name of ["Missing", "../capcut", ".."]) await expect(capcut().open(name)).rejects.toMatchObject({ code: "VIDEO_EDITOR_PROJECT_UNKNOWN" });
  });

  it.runIf(process.platform === "darwin")("refuses a project that is open in a running CapCut", async () => {
    makeProject();
    writeFileSync(join(project(), ".locked"), "");
    const running = createCapCut({ projects, runner: async () => ({ stdout: "1", stderr: "" }) });
    await expect(running.open("Talk")).rejects.toMatchObject({ code: "VIDEO_EDITOR_PROJECT_OPEN" });
    // Left over from a crash: CapCut is not running.
    expect(await capcut().open("Talk")).toHaveLength(1);
  });
});

describe("speech without words", () => {
  const word = (start: number, end: number) => ({ start, end });
  it("finds a take whisper skipped, across its short pauses", () => {
    expect(speechWithoutWords([word(0.3, 4.4), word(10, 11)], [word(4.4, 5.7), word(6.6, 6.9), word(11, 12)], 12)).toEqual([word(5.7, 10)]);
  });
  it("ignores breaths, pauses and tiny shifts, and never joins over a word", () => {
    expect(speechWithoutWords([word(0, 2), word(2.5, 4)], [], 4.3)).toEqual([]);
    expect(speechWithoutWords([word(1, 1.3)], [], 1.6)).toEqual([word(0, 1)]);
  });
});

const TAKES: [number, string][] = [
  [0.5, "Сьогодні ми поговоримо про паузи у"], [5, "Сьогодні ми поговоримо про паузи у ваших відео."], [10, "Спочатку треба записати гарний звук."],
];
/** A recordings stand-in with whisper's stretched word before the first pause. */
function recordings(): ModuleDefinition<unknown, RecordingsApi> & { requests: TranscribeMediaRequest[] } {
  const requests: TranscribeMediaRequest[] = [];
  const definition = fakeModule<unknown, RecordingsApi>("recordings", { start: async () => ({ stop: async () => undefined, provides: {
    async transcribeMedia(request) {
      requests.push(request);
      const phrases = TAKES.map(([start, phrase], take) => {
        const words = phrase.split(" ").map((word, index, all) => ({ start: start + index * 0.4, text: word,
          end: start + (index + 1) * 0.4 + (take === 0 && index === all.length - 1 ? 1 : 0) }));
        return { start, end: words.at(-1)!.end, speaker: "Owner", text: phrase, words };
      });
      const transcript = join(request.outputDirectory, `${request.key}.txt`);
      const words = join(request.outputDirectory, `${request.key}.words.json`);
      writeFileSync(transcript, "");
      writeFileSync(words, JSON.stringify({ version: 1, speakers: ["Owner"], phrases }));
      return { transcript, words, speakers: "separated" };
    } } }) });
  return Object.assign(definition, { requests });
}

/** 14 s: a tone where `TAKES` are spoken, silence elsewhere; the failed and the good take can go to different files. */
function makeVideo(path: string): void {
  const speech = TAKES.map(([start, phrase]) => `between(t,${start},${start + phrase.split(" ").length * 0.4})`).join("+");
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=160x90:r=10:d=14", "-f", "lavfi", "-i",
    `aevalsrc='0.5*sin(880*t)*(${speech})':d=14`, "-shortest", "-y", path]);
}

const scope = { ownerId: 1, botId: "bot", chatId: 1, topicId: null };

describe.runIf(tools)("video-editor module", () => {
  const call = (overrides: Partial<AbilityCall> = {}): AbilityCall => ({ scope, agentId: "editor", userId: 1, owner: true, workspace,
    signal: new AbortController().signal, ...overrides });
  async function started() {
    const wakes: string[] = [];
    const chat: ModuleChatBridge = { send: () => true, sendFile: async () => true, wake: async (_caller, _scope, note) => { wakes.push(note); return true; } };
    const whisper = recordings();
    const host = createModuleHost({ entries: [entry("recordings"), entry("video-editor", { agents: ["editor"], settings: { capcut: { projects } } })],
      loader: fakeLoader([whisper, videoEditor as ModuleDefinition]),
      core: fakeCore({ ownerWorkspaces: [workspace], managedRoots: [join(tmp, "data")],
        audio: { ffmpegPath: FFMPEG, ffprobePath: FFPROBE, whisperPath: "whisper-cli", vocabulary: [] } }),
      runtimeDataPath: join(tmp, "data"), diagnostics: { record: vi.fn() }, readInstructions: async () => "# instructions", chat: () => chat });
    await host.start();
    const invoke = async (verb: string, args: unknown, overrides?: Partial<AbilityCall>) =>
      await host.abilities().find(({ spec }) => spec.name === `video-editor_${verb}`)!.invoke(args, call(overrides)) as Record<string, unknown> & { ok: boolean };
    const note = async (count: number) => { await vi.waitFor(() => { expect(wakes.length).toBeGreaterThanOrEqual(count); }, { timeout: 20_000, interval: 25 }); return wakes[count - 1]!; };
    return { host, invoke, note, requests: whisper.requests };
  }
  /** Whether a second of the original timeline is still there: `first.mp4` holds 0–4 s, `second.mp4` the rest from its 1st second. */
  const plays = (second: number) => draftOf().tracks[0]!.segments.some(({ material_id, source_timerange: { start, duration } }) => {
    const [id, at] = second < 4 ? ["V0", second] : ["V1", second - 4 + 1];
    return material_id === id && at * 1e6 >= start && at * 1e6 < start + duration;
  });

  it("cuts a retake split between two files with the shared transcription, then takes answers, a drop and a restore", async () => {
    const [whole, one, two, photo] = ["talk.mp4", "first.mp4", "second.mp4", "photo.png"].map((name) => join(workspace, name)) as [string, string, string, string];
    makeVideo(whole);
    execFileSync(FFMPEG, ["-v", "error", "-t", "4", "-i", whole, "-y", one]);
    execFileSync(FFMPEG, ["-v", "error", "-ss", "3", "-i", whole, "-y", two]);
    execFileSync(FFMPEG, ["-v", "error", "-i", whole, "-frames:v", "1", "-y", photo]);
    makeProject({ clips: [{ media: one, seconds: 4 }, { media: two, from: 1, seconds: 10 }, { media: photo, seconds: 3, photo: true }] });
    const { host, invoke, note, requests } = await started();
    const first = await invoke("rough_cut", { project: "Talk" });
    expect(first).toMatchObject({ ok: true, state: "started", job: expect.stringMatching(/^Talk-[0-9a-f]{8}$/) });
    const job = first.job as string;
    const report = await note(1);
    expect(report).toContain("Retakes cut: 1");
    expect(report).toContain("Clips without speech, left whole: 1.");
    expect(draftOf().tracks[0]!.segments.at(-1)).toMatchObject({ material_id: "V2", source_timerange: { duration: 3_000_000 } });
    expect(requests).toMatchObject([{ durationSeconds: 17 }]);
    expect([plays(1), plays(6), plays(11), plays(4.5)]).toEqual([false, true, true, false]);

    const pending = await invoke("pending", { job }) as { ok: boolean; windows: { id: string; text_hash: string }[]; candidates: { id: string; text_hash: string }[] };
    expect(pending.windows).toHaveLength(1);
    expect(await invoke("decide", { job, windows: [{ id: pending.windows[0]!.id, text_hash: "old", cuts: [] }] }))
      .toMatchObject({ ok: false, code: "VIDEO_EDITOR_ANSWERS_REJECTED" });
    expect(await invoke("decide", { job, windows: pending.windows.map(({ id, text_hash }) => ({ id, text_hash, cuts: [] })),
      candidates: pending.candidates.map(({ id, text_hash }) => ({ id, text_hash, action: "reject" })) })).toMatchObject({ ok: true, state: "started", waiting: 0 });
    expect(await note(2)).not.toContain("Waiting for your answers");

    await invoke("drop", { job, start: 10.1, end: 10.5 });
    expect(await note(3)).toContain("Cut out 10.0–10.8 s.");
    expect(plays(10.3)).toBe(false);
    await invoke("restore", { job, start: 0.5, end: 2.5 });
    await note(4);
    expect([plays(1), plays(10.3)]).toEqual([true, false]);

    // Another run reuses the transcript and the owner's ranges.
    await invoke("rough_cut", { project: "Talk" });
    await note(5);
    expect(requests).toHaveLength(1);
    expect([plays(1), plays(10.3)]).toEqual([true, false]);
    expect(await invoke("status", {})).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining({ job, kind: "drop", stage: "done" })]),
      editors: [{ editor: "capcut", projects: ["Talk"] }] });

    // The owner's edit makes it another timeline: the old job no longer applies.
    const edited = draftOf();
    edited.tracks[0]!.segments.pop();
    writeFileSync(join(project(), "draft_info.json"), JSON.stringify(edited));
    expect(await invoke("drop", { job, start: 10.1, end: 10.5 })).toMatchObject({ ok: false, code: "VIDEO_EDITOR_TIMELINE_CHANGED" });
    await host.stop();
  }, 60_000);

  it("refuses strangers, missing files, files outside and unknown jobs", async () => {
    makeProject({ clips: [{ media: join(workspace, "missing.mp4") }] });
    makeProject({ name: "Outside", clips: [{ media: resolve("package.json") }] });
    const { host, invoke } = await started();
    const code = async (verb: string, args: unknown, overrides?: Partial<AbilityCall>) => (await invoke(verb, args, overrides)).code;
    expect(await code("rough_cut", { project: "Talk", editor: "premiere" })).toBe("VIDEO_EDITOR_EDITOR_UNKNOWN");
    expect(await code("rough_cut", { project: "Talk" })).toBe("VIDEO_EDITOR_VIDEO_MISSING");
    expect(await code("rough_cut", { project: "Outside" })).toBe("VIDEO_EDITOR_VIDEO_OUTSIDE");
    expect(await code("drop", { job: "../../x", start: 1, end: 2 })).toBe("VIDEO_EDITOR_JOB_UNKNOWN");
    expect((await invoke("rough_cut", { project: "Talk" }, { owner: false })).ok).toBe(false);
    expect(existsSync(join(project(), "densemble-original.json"))).toBe(false);
    await host.stop();
  }, 30_000);
});

describe.runIf(python)("retake pipeline", () => {
  it("passes its own Python tests", () => {
    execFileSync("python3", ["-B", "-m", "unittest", "discover", "-p", "test_*.py"], { cwd: pipelineDirectory(), stdio: "pipe" });
  }, 60_000);
});

import { describe, expect, it } from "vitest";
import { loadModule } from "../../src/modules/loader.js";
import { pipelineDirectory } from "../../src/modules/video-editor/index.js";

describe("video-editor module", () => {
  it("loads from its folder and keeps the pipeline scripts beside the source", async () => {
    const definition = await loadModule("video-editor");
    expect(definition?.id).toBe("video-editor");
    expect(definition?.abilities?.map((ability) => ability.name)).toEqual([
      "video-editor_rough_cut", "video-editor_drop", "video-editor_restore", "video-editor_status",
    ]);
    expect(pipelineDirectory()).toMatch(/src\/modules\/video-editor\/pipeline$/);
  });
});

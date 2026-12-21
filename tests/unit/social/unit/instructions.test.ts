import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { abilities } from "../../../../src/modules/social/abilities.js";

const text = readFileSync(new URL("../../../../src/modules/social/INSTRUCTIONS.md", import.meta.url), "utf8");

describe("INSTRUCTIONS.md", () => {
  it("describes every declared ability with Purpose, Inputs, Returns, Limits and Errors", () => {
    for (const ability of abilities) {
      const start = text.indexOf(`\n## ${ability.name}\n`);
      expect(start, `${ability.name} has a section`).toBeGreaterThan(-1);
      const rest = text.slice(start + 1);
      const next = rest.slice(3).search(/\n## /);
      const section = next === -1 ? rest : rest.slice(0, next + 3);
      for (const part of ["Purpose", "Inputs", "Returns", "Limits", "Errors"]) {
        expect(section, `${ability.name} has ### ${part}`).toContain(`\n### ${part}\n`);
      }
    }
  });

  it("keeps secrets out of chat and names the setup command, without prescribing what to post", () => {
    expect(text).toContain("social-setup");
    expect(text).toMatch(/never in chat/i);
    expect(text).toContain("links_not_tracked");
  });
});

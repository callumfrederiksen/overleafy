import { describe, expect, it } from "vitest";
import { TEMPLATES, templateFiles } from "./templates";

describe("templates", () => {
  it("each has a complete main.tex, and every file it names exists", () => {
    for (const t of TEMPLATES) {
      const files = templateFiles(t, "My Thesis");
      const main = files["main.tex"];
      expect(main, t.id).toMatch(/\\documentclass/);
      expect(main, t.id).toMatch(/\\begin\{document\}[\s\S]*\\end\{document\}/);
      expect(main, t.id).not.toContain("{{title}}");
      for (const m of main.matchAll(/\\(?:include|input)\{([^}]+)\}/g)) expect(files[`${m[1]}.tex`], `${t.id}: ${m[1]}`).toBeDefined();
      for (const m of main.matchAll(/\\addbibresource\{([^}]+)\}/g)) expect(files[m[1]], `${t.id}: ${m[1]}`).toBeDefined();
    }
  });

  it("puts the project name in the title, keeping only safe characters", () => {
    const article = TEMPLATES.find((t) => t.id === "article")!;
    expect(templateFiles(article, "Fluid Dynamics 2")["main.tex"]).toContain("\\title{Fluid Dynamics 2}");
    expect(templateFiles(article, "a$b{c}")["main.tex"]).toContain("\\title{abc}");
  });
});

import { describe, expect, it } from "vitest";
import { createLab } from "../../src/lanes/replicas";

describe("replicas lab", () => {
  it("diverges under loss for some seeds and always converges after anti-entropy", () => {
    let diverged = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const lab = createLab(seed);
      for (let i = 0; i < 3; i++) lab.edit();
      if (!lab.verdict().converged) diverged += 1;
      lab.sync();
      expect(lab.verdict()).toMatchObject({ converged: true, correct: true });
    }
    expect(diverged).toBeGreaterThan(10);
  });
});

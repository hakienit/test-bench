import { describe, expect, it } from "vitest";
import { ApiError, errorMessage, HOSTED_MESSAGES, HOSTED_RUN_ERRORS, MESSAGES, RUN_ERRORS } from "./api";

// TB-044 F1: a local instance has no VM, so the repository-not-ready texts must not send a tester there.

describe("repository-not-ready wording", () => {
  const refused = new ApiError(409, "repository-not-ready");

  it("F1: local, a refused run start reads the clone wording and never mentions the VM", () => {
    const text = errorMessage(refused);
    expect(text).toBe(errorMessage(refused, false));
    expect(text).toContain("clon");
    expect(text).toContain("Repositories tab");
    expect(text).not.toMatch(/\bVM\b/);
    expect(MESSAGES["repository-not-ready"]).not.toMatch(/\bVM\b/);
  });

  it("F1: hosted keeps its VM wording for the same code", () => {
    const text = errorMessage(refused, true);
    expect(text).toContain("VM");
    expect(text).toContain("Repositories tab");
    expect(text).toBe(HOSTED_MESSAGES["repository-not-ready"]);
    expect(text).not.toBe(errorMessage(refused));
  });

  it("F1: the hosted flag changes nothing for a code without a hosted text", () => {
    for (const code of ["repository-busy", "git-not-found", "folder-in-use"]) {
      expect(errorMessage(new ApiError(409, code), true)).toBe(errorMessage(new ApiError(409, code)));
      expect(HOSTED_MESSAGES[code]).toBeUndefined();
    }
    expect(errorMessage(new ApiError(500, "some-new-code"), true)).toBe("The request failed (some-new-code).");
    expect(errorMessage(new Error("boom"), true)).toBe("The server cannot be reached.");
  });

  it("F1: a run that ended repository-not-ready: the local text has no VM, the hosted override has", () => {
    expect(RUN_ERRORS["repository-not-ready"]).not.toMatch(/\bVM\b/);
    expect(RUN_ERRORS["repository-not-ready"]).toContain("Repositories tab");
    expect(HOSTED_RUN_ERRORS["repository-not-ready"]).toContain("VM");
    expect(HOSTED_RUN_ERRORS["repository-not-ready"]).toContain("Repositories tab");
  });
});

// TB-095 AC35: the table text of a run that ended tool-not-installed no longer tells a local user to run the install in a terminal, and the
// refusals of the new setup routes read as a sentence, not as "The request failed (code)".

describe("TB-095 repository setup wording", () => {
  it("AC35: the local tool-not-installed text points to the Repositories tab and no longer says to run its package install first", () => {
    expect(RUN_ERRORS["tool-not-installed"]).not.toContain("Run its package install first");
    expect(RUN_ERRORS["tool-not-installed"]).toContain("Repositories tab");
    expect(RUN_ERRORS["tool-not-installed"]).toContain("Set up");
  });

  it("AC37: the hosted tool-not-installed text is as before", () => {
    expect(HOSTED_RUN_ERRORS["tool-not-installed"]).toBe("The test tool is not installed in the repository. Check its dependencies on the project's Repositories tab.");
  });

  it("the refusals of the setup routes read as sentences", () => {
    for (const [status, code] of [[409, "repository-busy"], [409, "not-setting-up"], [400, "not-local"]] as const) {
      const text = errorMessage(new ApiError(status, code));
      expect(text, code).not.toContain("The request failed");
      expect(text, code).not.toContain(code);
    }
  });
});

import { describe, expect, it } from "vitest";
import { OperationInputError, operationsFor, runOperation } from "@bunizao/cli-kit/operations";
import { createIntentService } from "../src/intents.js";
import { intentContracts } from "../src/intent-contract.js";
import { moodleCatalog } from "../src/operations.js";
import * as core from "../src/core.js";
import { fixtureGateway, intentCalls } from "./fixtures/intent-site.js";

describe("moodle Operation catalog", () => {
  it("covers every intent contract, and only submit writes or needs local files", () => {
    expect(moodleCatalog.source).toBe("moodle");
    expect(moodleCatalog.operations.map(op => op.name)).toEqual(Object.keys(intentContracts));
    expect(moodleCatalog.operations.filter(op => op.mutates).map(op => op.name)).toEqual(["submit"]);
    expect(operationsFor(moodleCatalog, { filesystem: false }).map(op => op.name)).not.toContain("submit");
    expect(core.moodleCatalog).toBe(moodleCatalog);
  });

  it.each(intentCalls.filter(([name]) => name !== "file"))("%s runs through the catalog as through the intent service", async (name, args) => {
    const op = moodleCatalog.operations.find(candidate => candidate.name === name)!;
    expect(await runOperation(op, fixtureGateway(), args)).toEqual(await createIntentService(fixtureGateway()).run(name, args));
  });

  it("rejects input the schema refuses before calling Moodle", async () => {
    const due = moodleCatalog.operations.find(op => op.name === "due")!;
    await expect(runOperation(due, fixtureGateway(), { days: 0 })).rejects.toBeInstanceOf(OperationInputError);
  });

  it("returns the file with its bytes", async () => {
    const file = moodleCatalog.operations.find(op => op.name === "file")!;
    expect(file.output).toBeUndefined();
    const gateway = { ...fixtureGateway(), getFile: async () => ({ name: "a.pdf", mimeType: "application/pdf", bytes: 3, uri: "moodle://file/a.pdf", blob: "YWJj" }) };
    expect(await runOperation(file, gateway, { ref: 7 })).toMatchObject({ name: "a.pdf", blob: "YWJj" });
  });
});

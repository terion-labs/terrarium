import { describe, expect, test } from "bun:test";
import { runWithCleanup, selectScenarios } from "./lifecycle";

describe("integration run lifecycle", () => {
  test("rejects unknown, mixed and unavailable scenarios instead of passing an empty run", () => {
    expect(selectScenarios("full", [])).toEqual(["smoke", "full"]);
    expect(selectScenarios("full", ["full", "full"])).toEqual(["full"]);
    expect(() => selectScenarios("smoke", ["full"])).toThrow("Invalid --only");
    expect(() => selectScenarios("full", ["smoke", "typo"])).toThrow("Invalid --only");
    expect(() => selectScenarios("full", [""])).toThrow("Invalid --only");
  });

  test("retains only failed runs and preserves both errors when teardown fails", async () => {
    const primary = new Error("scenario");
    const cleanupError = new Error("cleanup");
    const events: string[] = [];
    const pass = async () => {};
    const fail = async () => { throw primary; };
    const cleanup = async () => { events.push("cleanup"); };
    const failedCleanup = async () => { throw cleanupError; };
    const retain = () => { events.push("retain"); };
    await runWithCleanup(pass, cleanup, true, retain);
    await expect(runWithCleanup(fail, cleanup, true, retain)).rejects.toBe(primary);
    await expect(runWithCleanup(fail, cleanup, false, retain)).rejects.toBe(primary);
    expect(events).toEqual(["cleanup", "retain", "cleanup"]);
    await expect(runWithCleanup(pass, failedCleanup, false, retain)).rejects.toBe(cleanupError);
    const both = await runWithCleanup(fail, failedCleanup, false, retain).catch(error => error);
    expect(both.cause).toBe(primary);
    expect(both.errors).toEqual([primary, cleanupError]);
  });
});

import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { TERRARIUM_VERSION } from "../generated/build-info";
import type { StoragePlan } from "./storage-plan";

// A drift check for the reviewed inputs. Authorization still belongs to the host.
export function planId(operation: string, inputs: unknown): string {
  const bytes = JSON.stringify([hostname(), TERRARIUM_VERSION, operation, inputs]);
  return "v1-" + createHash("sha256").update(bytes).digest("hex");
}

export function installPlanId(storage: StoragePlan, joiner: boolean) {
  return planId("install", { storage, joiner });
}

export function assertApproval(expected: unknown, current: string) {
  if (expected !== current) throw new Error("The plan has changed or its ID is invalid. Review a new plan before applying.");
}

import type {
  ExperimentalFixedTabTargetContract,
  JsonValue,
} from "@get-bb/plugin-sdk";
import {
  BTW_TAB_ID,
  btwTabTargetSchema,
  type BtwTabTarget,
} from "./contract.js";

export const btwTabTarget: ExperimentalFixedTabTargetContract<BtwTabTarget> = {
  validate(value: JsonValue): value is BtwTabTarget {
    return btwTabTargetSchema.safeParse(value).success;
  },
};

export const BTW_TAB_REFERENCE = {
  id: BTW_TAB_ID,
  context: { kind: "thread" },
  availability: "fixed",
  experimental_target: btwTabTarget,
} as const;

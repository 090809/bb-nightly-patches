import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

describe("public SDK boundary", () => {
  it("uses only public SDK and package dependencies", () => {
    const packageRoot = fileURLToPath(new URL("../", import.meta.url));
    const scan = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^quickjs-emscripten$/, /^minimatch$/, /^vitest\/config$/],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});

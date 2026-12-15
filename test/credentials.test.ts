import { describe, expect, it } from "vitest";
import { envVarBaseName, envVarNamesForProvider, readEnvApiKey } from "../dist/credentials.js";

describe("envVarBaseName", () => {
  it("uppercases and sanitizes the provider id", () => {
    expect(envVarBaseName("ocp")).toBe("OCP");
    expect(envVarBaseName("my-proxy")).toBe("MY_PROXY");
    expect(envVarBaseName("9router")).toBe("9ROUTER");
    expect(envVarBaseName("a/b.c")).toBe("A_B_C");
  });
});

describe("envVarNamesForProvider", () => {
  it("returns the documented names in priority order", () => {
    expect(envVarNamesForProvider("demo")).toEqual([
      "OCP_DEMO_API_KEY",
      "OPENCODE_DEMO_API_KEY",
      "OPENCODE_DEMO__API_KEY",
    ]);
  });

  it("sanitizes the id inside each name", () => {
    expect(envVarNamesForProvider("my-proxy")[0]).toBe("OCP_MY_PROXY_API_KEY");
  });
});

describe("readEnvApiKey", () => {
  it("returns the first set variable in priority order", () => {
    expect(readEnvApiKey("demo", { OCP_DEMO_API_KEY: "a", OPENCODE_DEMO_API_KEY: "b" })).toBe("a");
    expect(readEnvApiKey("demo", { OPENCODE_DEMO_API_KEY: "b", OPENCODE_DEMO__API_KEY: "c" })).toBe("b");
    expect(readEnvApiKey("demo", { OPENCODE_DEMO__API_KEY: "c" })).toBe("c");
  });

  it("ignores empty values and missing variables", () => {
    expect(readEnvApiKey("demo", { OCP_DEMO_API_KEY: "" })).toBeUndefined();
    expect(readEnvApiKey("demo", {})).toBeUndefined();
  });
});

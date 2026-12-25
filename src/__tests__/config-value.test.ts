/**
 * `vibe backup config set` reads booleans, numbers and, for customS3, a JSON
 * object, so Custom S3 storage can be set up from the CLI (BOFF-33915).
 */
import { describe, expect, it } from "bun:test";

import { parseConfigValue } from "../commands.js";

describe("parseConfigValue", () => {
  it("reads booleans and numbers", () => {
    expect(parseConfigValue("true")).toBe(true);
    expect(parseConfigValue("false")).toBe(false);
    expect(parseConfigValue("3600000")).toBe(3600000);
  });

  it("keeps other text as it is", () => {
    expect(parseConfigValue("custom-s3")).toBe("custom-s3");
    expect(parseConfigValue(" ")).toBe(" ");
  });

  it("reads a JSON object for customS3", () => {
    expect(
      parseConfigValue(
        ' {"endpoint":"https://s3.example.com","bucket":"b","region":"r"} ',
      ),
    ).toEqual({ endpoint: "https://s3.example.com", bucket: "b", region: "r" });
  });

  it("says how to pass JSON that does not parse", () => {
    expect(() => parseConfigValue("{bucket: b}")).toThrow(
      'Keep it in a file and pass "$(cat s3.json)"',
    );
  });

  it("refuses an object followed by other text", () => {
    expect(() => parseConfigValue("{}garbage")).toThrow("could not be read");
    expect(parseConfigValue("{}")).toEqual({});
  });
});

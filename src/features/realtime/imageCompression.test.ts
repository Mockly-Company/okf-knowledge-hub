import { describe, expect, it } from "vitest";
import {
  computeScaledDimensions,
  validateImageFileForCompression,
} from "./imageCompression";

describe("imageCompression", () => {
  it("rejects SVG images and unsupported formats for security", () => {
    expect(() =>
      validateImageFileForCompression({
        name: "payload.svg",
        type: "image/svg+xml",
        size: 512,
      }),
    ).toThrow(/SVG/);

    expect(() =>
      validateImageFileForCompression({
        name: "script.html",
        type: "text/html",
        size: 512,
      }),
    ).toThrow(/PNG, JPEG, WebP, GIF/);

    expect(() =>
      validateImageFileForCompression({
        name: "shot.png",
        type: "image/png",
        size: 1024,
      }),
    ).not.toThrow();
  });

  it("scales large dimensions proportionally down to 2048px max", () => {
    expect(computeScaledDimensions(4096, 2048)).toEqual({
      width: 2048,
      height: 1024,
    });
    expect(computeScaledDimensions(800, 600)).toEqual({
      width: 800,
      height: 600,
    });
  });
});

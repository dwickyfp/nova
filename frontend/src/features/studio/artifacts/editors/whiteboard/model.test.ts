import { describe, expect, it } from "vitest";
import { boardBody, boundsOf, inside, shapeCount } from "./model";

describe("whiteboard model", () => {
  it("measures boxes and paths", () => {
    expect(boundsOf({ shape_id: "a", type: "rect", x: 10, y: 20, w: 30, h: 40, fill: "lake", text: "" })).toEqual({ x: 10, y: 20, w: 30, h: 40 });
    expect(boundsOf({ shape_id: "p", type: "arrow", points: [[50, 10], [20, 70]] })).toEqual({ x: 20, y: 10, w: 30, h: 60 });
  });
  it("finds shapes inside a marked area", () => {
    expect(inside({ x: 0, y: 0, w: 100, h: 100 }, { x: 10, y: 10, w: 20, h: 20 })).toBe(true);
    expect(inside({ x: 0, y: 0, w: 100, h: 100 }, { x: 90, y: 10, w: 20, h: 20 })).toBe(false);
  });
  it("reads an empty or partial body", () => {
    expect(boardBody({ body: {} })).toEqual({ shapes: [], locked: false });
    expect(shapeCount(1)).toBe("1 shape");
    expect(shapeCount(4)).toBe("4 shapes");
  });
});

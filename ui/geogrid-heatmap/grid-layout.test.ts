import { describe, expect, test } from "bun:test";
import { gridPositions } from "./grid-layout";

describe("gridPositions", () => {
  test("puts north at the top and west on the left, whatever the input order", () => {
    const points = [
      { lat: "37.78", lng: "-122.39" }, // south-east
      { lat: "37.80", lng: "-122.41" }, // north-west
      { lat: "37.79", lng: "-122.40" }, // center
    ];
    expect(gridPositions(points, 3)).toEqual([
      { row: 3, column: 3 }, { row: 1, column: 1 }, { row: 2, column: 2 },
    ]);
  });

  test("gives every point of a full grid its own cell despite small coordinate differences", () => {
    const points = [];
    for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
      points.push({ lat: 37.8 - r * 0.0014 + (c % 2) * 1e-6, lng: -122.4 + c * 0.0018 });
    }
    const cells = gridPositions(points, 7).map(p => `${p!.row},${p!.column}`);
    expect(new Set(cells).size).toBe(49);
    expect(cells[0]).toBe("1,1");
    expect(cells[48]).toBe("7,7");
  });

  test("skips a point without coordinates", () => {
    expect(gridPositions([{ lat: "x", lng: 1 }, { lat: 1, lng: 1 }], 3)).toEqual([null, { row: 1, column: 1 }]);
  });
});

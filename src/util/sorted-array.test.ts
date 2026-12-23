import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sortedInsert } from "./sorted-array.ts";

const compareNum = function (a: number, b: number): number {
  return a - b;
};

describe("sorted-array", () => {
  it("should insert correctly", () => {
    const array: number[] = [];//[1,5,7,9,15,18,20];

    sortedInsert(array, 7, compareNum);
    assert.deepEqual(array, [7]);

    sortedInsert(array, 5, compareNum);
    assert.deepEqual(array, [5, 7]);

    sortedInsert(array, 1, compareNum);
    assert.deepEqual(array, [1, 5, 7]);

    sortedInsert(array, 18, compareNum);
    assert.deepEqual(array, [1, 5, 7, 18]);

    sortedInsert(array, 9, compareNum);
    assert.deepEqual(array, [1, 5, 7, 9, 18]);

    sortedInsert(array, 15, compareNum);
    assert.deepEqual(array, [1, 5, 7, 9, 15, 18]);

    sortedInsert(array, 20, compareNum);
    assert.deepEqual(array, [1, 5, 7, 9, 15, 18, 20]);

    sortedInsert(array, 20, compareNum);
    assert.deepEqual(array, [1, 5, 7, 9, 15, 18, 20, 20]);

    sortedInsert(array, 1, compareNum);
    assert.deepEqual(array, [1, 1, 5, 7, 9, 15, 18, 20, 20]);

    sortedInsert(array, 9, compareNum);
    assert.deepEqual(array, [1, 1, 5, 7, 9, 9, 15, 18, 20, 20]);

    sortedInsert(array, 10, compareNum);
    assert.deepEqual(array, [1, 1, 5, 7, 9, 9, 10, 15, 18, 20, 20]);
  });
});

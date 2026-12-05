import { expect, test } from "@playwright/test";
import { nextDeleteStage } from "../src/lib/data-delete";

test("open shows the orange confirmation and cancel closes it", () => {
  expect(nextDeleteStage("closed", "open")).toBe("orange");
  expect(nextDeleteStage("orange", "cancel")).toBe("closed");
});

test("continue opens the red confirmation; confirm on orange is a mismatch", () => {
  expect(nextDeleteStage("orange", "continue")).toBe("red");
  expect(nextDeleteStage("orange", "confirm")).toBe("orange");
  expect(nextDeleteStage("orange", "cancel")).toBe("closed");
});

test("red confirmation deletes only after Onayla", () => {
  expect(nextDeleteStage("red", "confirm")).toBe("done");
  expect(nextDeleteStage("red", "cancel")).toBe("closed");
});

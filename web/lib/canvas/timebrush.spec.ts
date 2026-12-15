import { expect, test } from "@playwright/test";

import { bucketAtTime } from "./timebrush";

const hist = {
  // The server rounds outward: buckets reach beyond the displayed domain.
  from_ns: 1000,
  until_ns: 5000,
  step_ns: 500,
  totals: [1, 2, 3, 4, 5, 6, 7, 8],
};

test("a hover time maps to the bucket whose own span contains it", () => {
  expect(bucketAtTime(hist, 1499)).toEqual({ index: 0, from: 1000, until: 1500 });
  expect(bucketAtTime(hist, 1500)).toEqual({ index: 1, from: 1500, until: 2000 });
  expect(bucketAtTime(hist, 4499)).toEqual({ index: 6, from: 4000, until: 4500 });
  expect(bucketAtTime(hist, 4500)).toEqual({ index: 7, from: 4500, until: 5000 });
});

test("times outside the histogram clamp to the first and last bucket", () => {
  expect(bucketAtTime(hist, 0)?.index).toBe(0);
  expect(bucketAtTime(hist, 99_999)?.index).toBe(7);
  expect(bucketAtTime(hist, 99_999)?.from).toBe(4500);
});

test("zero step falls back to an even split of the histogram span", () => {
  const even = bucketAtTime(
    { from_ns: 0, until_ns: 400, step_ns: 0, totals: [1, 1, 1, 1] },
    150,
  );
  expect(even).toEqual({ index: 1, from: 100, until: 200 });
});

test("an empty histogram has no bucket", () => {
  expect(bucketAtTime({ ...hist, totals: [] }, 2000)).toBeNull();
});

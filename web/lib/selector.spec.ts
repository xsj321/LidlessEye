import { expect, test } from "@playwright/test";

import { composeSelector, parseSelector } from "./selector";

test("deep links preserve quoted commas and empty label values", () => {
  const input = "path='a,b',env=\"\",service=\"api\"";
  expect(parseSelector(input)).toEqual([
    { raw: "path='a,b'" },
    { raw: 'env=""' },
    { label: "service", op: "=", value: "api" },
  ]);
  expect(composeSelector(parseSelector(input))).toBe(input);
  expect(parseSelector("*")).toEqual([]);
});

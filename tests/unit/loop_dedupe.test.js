"use strict";

const { test } = require("node:test");
const assert = require("node:assert");

const { canonicalCycleKey, dedupeCycles } = require("../../utils/loop_dedupe");

test("canonicalCycleKey is invariant under cycle rotation", () => {
  const a = canonicalCycleKey(["ACC-1", "ACC-2", "ACC-3", "ACC-1"]);
  const b = canonicalCycleKey(["ACC-2", "ACC-3", "ACC-1", "ACC-2"]);
  const c = canonicalCycleKey(["ACC-3", "ACC-1", "ACC-2", "ACC-3"]);
  assert.strictEqual(a, b);
  assert.strictEqual(b, c);
});

test("canonicalCycleKey distinguishes different memberships", () => {
  const a = canonicalCycleKey(["ACC-1", "ACC-2", "ACC-3", "ACC-1"]);
  const b = canonicalCycleKey(["ACC-1", "ACC-2", "ACC-4", "ACC-1"]);
  assert.notStrictEqual(a, b);
});

test("canonicalCycleKey handles open routes (no repeated closing node)", () => {
  assert.strictEqual(
    canonicalCycleKey(["ACC-2", "ACC-1", "ACC-3"]),
    canonicalCycleKey(["ACC-1", "ACC-2", "ACC-3", "ACC-1"]),
  );
});

test("dedupeCycles keeps the first of each rotation family", () => {
  const cycles = [
    { accounts: ["A", "B", "C", "A"], totalVolume: 100 },
    { accounts: ["B", "C", "A", "B"], totalVolume: 100 },
    { accounts: ["D", "E", "D"], totalVolume: 50 },
    { accounts: ["C", "A", "B", "C"], totalVolume: 100 },
    { accounts: ["F", "G", "H", "I", "F"], totalVolume: 10 },
  ];
  const unique = dedupeCycles(cycles);
  assert.strictEqual(unique.length, 3);
  assert.deepStrictEqual(unique.map((c) => c.accounts[0]), ["A", "D", "F"]);
});

test("dedupeCycles works on plain routes when objects lack fields", () => {
  const routes = [
    ["X", "Y", "Z", "X"],
    ["Y", "Z", "X", "Y"],
    ["Q", "Q"],
  ];
  const unique = dedupeCycles(routes);
  assert.strictEqual(unique.length, 2);
});

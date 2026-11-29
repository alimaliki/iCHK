import assert from "node:assert/strict";
import test from "node:test";
import { filterTasksByClosedDateRange } from "./taskDateRange.js";

const tasks = [
  { id: "before", closedAt: new Date(2026, 10, 26, 12).toISOString() },
  { id: "start", closedAt: new Date(2026, 10, 27, 12).toISOString() },
  { id: "end", closedAt: new Date(2026, 10, 28, 12).toISOString() },
  { id: "after", closedAt: new Date(2026, 10, 29, 12).toISOString() },
  { id: "missing" },
  { id: "invalid", closedAt: "not-a-date" },
];

test("includes both selected closing dates", () => {
  const filtered = filterTasksByClosedDateRange(tasks, "2026-11-27", "2026-11-28");
  assert.deepEqual(filtered.map((task) => task.id), ["start", "end"]);
});

test("supports a one-sided range and excludes missing or invalid close dates", () => {
  const filtered = filterTasksByClosedDateRange(tasks, "", "2026-11-27");
  assert.deepEqual(filtered.map((task) => task.id), ["before", "start"]);
});

test("keeps all completed tasks when no date bounds are set", () => {
  assert.equal(filterTasksByClosedDateRange(tasks), tasks);
});

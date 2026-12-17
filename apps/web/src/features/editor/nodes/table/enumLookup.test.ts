import { test } from "node:test";
import assert from "node:assert/strict";
import { createEnumLookup } from "./enumLookup";

test("a column type finds its enum however it is spelled", () => {
  const status = { id: "e1", name: "Log_type", values: [], position: { x: 0, y: 0 } };
  const find = createEnumLookup([status]);
  for (const type of ["Log_type", "log_type", '"Log_type"', "public.Log_type", "Log_type[]"]) {
    assert.equal(find(type), status, type);
  }
  assert.equal(find("varchar(191)"), undefined);
  assert.equal(createEnumLookup([])("Log_type"), undefined);
});

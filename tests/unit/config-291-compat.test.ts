import assert from "node:assert/strict";
import test from "node:test";
import { bridgeConfigSchema } from "../../src/config/schema.js";
import { legacy291Cases } from "../fakes/config-291.js";

for (const { name, raw } of legacy291Cases) {
  test("旧版安装样例仅作历史证据，V10 拒绝载入或隐式扩权 " + name, () => {
    assert.equal(bridgeConfigSchema.safeParse(raw).success, false);
    assert.equal(bridgeConfigSchema.safeParse({ ...raw, schemaVersion: 10 }).success, false);
  });
}

// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanFixture } from "./helpers.ts";

test("report: the manifest holds no diagnostics", () => {
  assert.ok(!("diagnostics" in scanFixture("checks").manifest));
});

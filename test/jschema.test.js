// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Saluca Labs
//
// T1.16a1a: the schema checker looks up own properties only. Every object inherits `constructor` and
// `toString`, so an inherited lookup would accept them as declared, or as present when they are missing.

import assert from "node:assert/strict";
import { describe, it, expect } from "./expect.js";
import { validate } from "./support/jschema.js";

const INHERITED = ["constructor", "toString"];
const errors = (schema, value) => validate(schema, schema, value);

describe("T1.16a1a: the schema checker uses own-property lookup", () => {
  for (const name of INHERITED) {
    it(`an own extra field named ${name} is refused`, () => {
      const closed = { type: "object", additionalProperties: false, properties: { a: { type: "string" } } };
      expect(errors(closed, { a: "x" })).toEqual([]);
      expect(errors(closed, { a: "x", [name]: 1 })).toEqual([`$: unexpected ${name}`]);
    });

    it(`a required field named ${name} is missing unless the value has its own`, () => {
      const needs = { type: "object", required: [name] };
      expect(errors(needs, {})).toEqual([`$: missing ${name}`]);
      expect(errors(needs, { [name]: 1 })).toEqual([]);
    });
  }

  for (const name of [...INHERITED, "__proto__"])
    it(`a $ref to an undeclared definition named ${name} throws, whether or not there are $defs`, () => {
      const ref = { $ref: "#/$defs/" + name };
      for (const root of [{ $defs: { a: { type: "string" } } }, { $defs: {} }, {}])
        assert.throws(() => validate(root, ref, 1), /unresolvable \$ref/);
    });

  it("a $ref to an own definition named constructor or toString is followed", () => {
    for (const name of INHERITED) {
      const root = { $defs: { [name]: { type: "string" } } };
      expect(validate(root, { $ref: "#/$defs/" + name }, "x")).toEqual([]);
      expect(validate(root, { $ref: "#/$defs/" + name }, 1)).toEqual(["$: type number not in string"]);
    }
  });
});
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { validators, validateContact } = require("../js/main.js");

test("name validator rejects empty and short values", () => {
  assert.notEqual(validators.name(""), "");
  assert.notEqual(validators.name("A"), "");
  assert.equal(validators.name("Al"), "");
});

test("email validator requires a plausible address", () => {
  assert.notEqual(validators.email(""), "");
  assert.notEqual(validators.email("not-an-email"), "");
  assert.notEqual(validators.email("a@b"), "");
  assert.notEqual(validators.email("a@b.c"), "");
  assert.equal(validators.email("hello@example.com"), "");
});

test("message validator requires at least 10 characters", () => {
  assert.notEqual(validators.message(""), "");
  assert.notEqual(validators.message("too short"), "");
  assert.equal(validators.message("This is long enough."), "");
});

test("validateContact reports every invalid field", () => {
  const result = validateContact({ name: "", email: "nope", message: "hi" });
  assert.equal(result.valid, false);
  assert.deepEqual(Object.keys(result.errors).sort(), [
    "email",
    "message",
    "name",
  ]);
});

test("validateContact trims values and accepts a complete form", () => {
  const result = validateContact({
    name: "  Ada Lovelace  ",
    email: "  ada@example.com ",
    message: "  I would like to talk about a new website.  ",
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, {});
});

test("validateContact tolerates missing fields", () => {
  const result = validateContact();
  assert.equal(result.valid, false);
  assert.deepEqual(Object.keys(result.errors).sort(), [
    "email",
    "message",
    "name",
  ]);
});

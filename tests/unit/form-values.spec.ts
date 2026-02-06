import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import {
  buildFormData,
  collectFormValues,
  entryHasFile,
  formEntriesToPayload
} from "../../packages/runtime/dist/forms/values.js";

function buildForm(html) {
  const { document, window } = parseHTML(html);
  if (!globalThis.HTMLInputElement) {
    globalThis.Element = window.Element;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.HTMLInputElement = window.HTMLInputElement;
    globalThis.HTMLSelectElement = window.HTMLSelectElement;
    globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  }
  const form = document.querySelector("form");
  const sampleSelect = form?.querySelector("select");
  if (sampleSelect) {
    globalThis.HTMLSelectElement = sampleSelect.constructor;
  }
  const sampleInput = form?.querySelector("input");
  if (sampleInput) {
    globalThis.HTMLInputElement = sampleInput.constructor;
  }
  if (form) {
    Object.defineProperty(form, "elements", {
      value: form.querySelectorAll("input, select, textarea"),
      configurable: true
    });
  }
  return form;
}

function payloadFromForm(form) {
  const entries = collectFormValues(form);
  return formEntriesToPayload(entries);
}

test("collectFormValues maps core types for JSON payload", () => {
  const form = buildForm(`
    <form>
      <input name="name" type="text" value="" />
      <input name="age" type="number" value="" />
      <input name="score" type="text" hy-type="number" value="12.5" />
      <input name="dob" type="date" value="2026-02-05" />
      <input name="agree" type="checkbox" />
      <select name="role">
        <option value=""></option>
        <option value="admin" selected>admin</option>
      </select>
      <select name="tags" multiple>
        <option value="a" selected>a</option>
        <option value="b" selected>b</option>
      </select>
      <input type="radio" name="status" value="active" />
      <input type="radio" name="status" value="inactive" checked />
    </form>
  `);
  form.querySelector('input[name="agree"]').checked = false;
  const tags = form.querySelector('select[name="tags"]');
  tags.multiple = true;
  const tagOptions = tags.querySelectorAll("option");
  Object.defineProperty(tags, "selectedOptions", {
    value: [tagOptions[0], tagOptions[1]],
    configurable: true
  });
  form.querySelector('input[value="inactive"]').checked = true;

  const payload = payloadFromForm(form);
  assert.equal(payload.name, "");
  assert.equal(payload.age, null);
  assert.equal(payload.score, 12.5);
  assert.ok(payload.dob instanceof Date);
  assert.equal(payload.agree, false);
  assert.equal(payload.role, "admin");
  assert.deepEqual(payload.tags, ["a", "b"]);
  assert.equal(payload.status, "inactive");
});

test("optional radio/select become null when unselected", () => {
  const form = buildForm(`
    <form>
      <select name="role">
        <option value="" selected></option>
        <option value="admin">admin</option>
      </select>
      <input type="radio" name="status" value="active" />
      <input type="radio" name="status" value="inactive" />
    </form>
  `);

  const payload = payloadFromForm(form);
  assert.equal(payload.role, null);
  assert.equal(payload.status, null);
});

test(
  "file entries are preserved for multipart payloads",
  { skip: typeof File === "undefined" || typeof FormData === "undefined" },
  () => {
    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    const entries = [
      { name: "file", value: file },
      { name: "title", value: "report" }
    ];

    assert.equal(entryHasFile(entries[0].value), true);
    const payload = formEntriesToPayload(entries);
    assert.equal(payload.file, "hello.txt");
    assert.equal(payload.title, "report");

    const formData = buildFormData(entries);
    const formFile = formData.get("file");
    assert.ok(formFile instanceof File);
    assert.equal(formFile.name, "hello.txt");
    assert.equal(formData.get("title"), "report");
  }
);

type FormValue = string | number | boolean | null | Date | File;
export type FormEntry = { name: string; value: FormValue | FormValue[] };
type LogFileValue = {
  filename: string;
  contentType: string;
  size: number;
  content: "(dummy)";
};
type LogFormValue = string | number | boolean | null | LogFileValue;
type LogFormEntry = { name: string; value: LogFormValue | LogFormValue[] };

export function collectFormValues(form: HTMLFormElement): FormEntry[] {
  return collectFormValuesInternal(form, { includeFiles: true });
}

export function collectFormValuesWithoutFiles(form: HTMLFormElement): FormEntry[] {
  return collectFormValuesInternal(form, { includeFiles: false });
}

function isFormValueControlElement(
  element: Element
): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  if (element instanceof HTMLInputElement) {
    return Boolean(element.name);
  }
  if (element instanceof HTMLSelectElement) {
    return Boolean(element.name);
  }
  if (element instanceof HTMLTextAreaElement) {
    return Boolean(element.name);
  }
  return false;
}

export function applyHyTypeValidation(form: HTMLFormElement): void {
  const controls = Array.from(form.elements).filter(isFormValueControlElement);
  for (const control of controls) {
    if (!control.name) {
      continue;
    }
    const override = getHyType(control);
    if (override !== "number") {
      continue;
    }
    const value = control.value;
    if (value === "") {
      control.setCustomValidity("");
      continue;
    }
    const numeric = Number(value);
    if (Number.isNaN(numeric)) {
      control.setCustomValidity("Invalid number.");
    } else {
      control.setCustomValidity("");
    }
  }
}

function collectFormValuesInternal(form: HTMLFormElement, options: { includeFiles: boolean }): FormEntry[] {
  const controls = Array.from(form.elements).filter(isFormValueControlElement);
  const entries: FormEntry[] = [];
  const radioGroups = new Map<string, { required: boolean; hasValue: boolean }>();

  for (const control of controls) {
    if (control.disabled || !control.name) {
      continue;
    }
    const required = control.hasAttribute("required");
    const override = getHyType(control);

    if (control instanceof HTMLInputElement) {
      const type = control.type;
      switch (type) {
        case "submit":
        case "button":
        case "reset":
          continue;
        case "file": {
          if (!options.includeFiles) {
            continue;
          }
          const files = Array.from(control.files ?? []);
          if (files.length === 0) {
            continue;
          }
          entries.push({ name: control.name, value: control.multiple ? files : files[0] });
          continue;
        }
        case "checkbox":
          entries.push({ name: control.name, value: control.checked });
          continue;
        case "radio": {
          const group = radioGroups.get(control.name) ?? { required: false, hasValue: false };
          group.required ||= required;
          if (control.checked) {
            group.hasValue = true;
            entries.push({ name: control.name, value: control.value });
          }
          radioGroups.set(control.name, group);
          continue;
        }
        case "number": {
          const value = coerceNumber(control.value, required);
          entries.push({ name: control.name, value });
          continue;
        }
        case "date": {
          const value = coerceDate(control.value, required);
          entries.push({ name: control.name, value });
          continue;
        }
        default:
          break;
      }
    }

    if (override === "number") {
      const value = coerceNumber(control.value, required);
      entries.push({ name: control.name, value });
      continue;
    }

    if (control instanceof HTMLSelectElement) {
      if (control.multiple) {
        const values = Array.from(control.selectedOptions).map((option) => option.value);
        entries.push({ name: control.name, value: values });
        continue;
      }
      if (!required && control.value === "") {
        entries.push({ name: control.name, value: null });
        continue;
      }
    }

    if (control instanceof HTMLInputElement && control.multiple) {
      const values = control.value === "" ? [] : [control.value];
      entries.push({ name: control.name, value: values });
      continue;
    }

    entries.push({ name: control.name, value: control.value });
  }

  for (const [name, group] of radioGroups.entries()) {
    if (!group.hasValue && !group.required) {
      entries.push({ name, value: null });
    }
  }

  return entries;
}

function getHyType(control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): string | null {
  const raw = control.getAttribute("hy-type");
  if (!raw) {
    return null;
  }
  const value = raw.trim().toLowerCase();
  return value || null;
}

function coerceNumber(value: string, required: boolean): number | null {
  if (value === "") {
    return required ? null : null;
  }
  const numeric = Number(value);
  if (Number.isNaN(numeric)) {
    return required ? null : null;
  }
  return numeric;
}

function coerceDate(value: string, required: boolean): Date | null {
  if (value === "") {
    return required ? null : null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return required ? null : null;
  }
  return parsed;
}

export function formEntriesToPayload(entries: FormEntry[]): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const entry of entries) {
    const value = normalizeEntryValue(entry.value);
    if (Object.prototype.hasOwnProperty.call(data, entry.name)) {
      const existing = data[entry.name];
      if (Array.isArray(existing)) {
        data[entry.name] = existing.concat(value);
      } else {
        data[entry.name] = Array.isArray(value) ? [existing as FormValue, ...value] : [existing as FormValue, value];
      }
    } else {
      data[entry.name] = value;
    }
  }
  return data;
}

export function buildUrlSearchParams(entries: FormEntry[]): URLSearchParams {
  const params = new URLSearchParams();
  for (const entry of entries) {
    const value = entry.value;
    if (value == null) {
      params.append(entry.name, "");
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(entry.name, stringifyFormValue(item));
      }
      continue;
    }
    params.append(entry.name, stringifyFormValue(value));
  }
  return params;
}

export function buildFormData(entries: FormEntry[]): FormData {
  const formData = new FormData();
  for (const entry of entries) {
    const value = entry.value;
    if (value == null) {
      formData.append(entry.name, "");
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        formData.append(entry.name, item instanceof File ? item : stringifyFormValue(item));
      }
      continue;
    }
    formData.append(entry.name, value instanceof File ? value : stringifyFormValue(value));
  }
  return formData;
}

function normalizeEntryValue(value: FormValue | FormValue[]): FormValue | FormValue[] {
  if (Array.isArray(value)) {
    return value.map((item) => (item instanceof File ? item.name : item));
  }
  if (value instanceof File) {
    return value.name;
  }
  return value;
}

function stringifyFormValue(value: FormValue): string {
  if (value == null) {
    return "";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

export function entryHasFile(value: FormValue | FormValue[]): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => item instanceof File);
  }
  return value instanceof File;
}

export function maskEntriesForLog(entries: FormEntry[]): LogFormEntry[] {
  return entries.map((entry) => ({
    name: entry.name,
    value: maskEntryValue(entry.value)
  }));
}

function maskEntryValue(value: FormValue | FormValue[]): LogFormValue | LogFormValue[] {
  if (Array.isArray(value)) {
    return value.map((item) => maskScalarValue(item));
  }
  if (value instanceof File) {
    return fileToLogObject(value);
  }
  return maskScalarValue(value);
}

function maskScalarValue(value: FormValue): LogFormValue {
  if (value instanceof File) {
    return fileToLogObject(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function fileToLogObject(file: File): LogFileValue {
  return {
    filename: file.name,
    contentType: file.type || "application/octet-stream",
    size: file.size,
    content: "(dummy)"
  };
}

export function formEntriesToLogPayload(entries: LogFormEntry[]): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const entry of entries) {
    const value = entry.value;
    if (Object.prototype.hasOwnProperty.call(data, entry.name)) {
      const existing = data[entry.name];
      if (Array.isArray(existing)) {
        data[entry.name] = existing.concat(value);
      } else {
        data[entry.name] = Array.isArray(value)
          ? [existing as LogFormValue, ...value]
          : [existing as LogFormValue, value];
      }
    } else {
      data[entry.name] = value;
    }
  }
  return data;
}

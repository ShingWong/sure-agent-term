// SPDX-License-Identifier: MIT
// Pure form state for the M3b-2 CRUD panels. No DOM here: main.ts renders the
// sure-factor generated `renderForm` with these field lists, while this module
// owns values, client-side validation, server-error mapping and the payload
// shape. Keeping it pure lets `node --test` cover form state without a browser.

export type ResourceKind = "host" | "group" | "key" | "scriptlet";

export type FieldControl = "text" | "password" | "select" | "textarea";

/** The subset of a sure-factor FieldSpec this module needs. */
export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly control: FieldControl;
  readonly inputType?: "text" | "number" | "password" | "email" | "tel" | "date";
  readonly required: boolean;
  readonly options?: readonly string[];
  readonly help?: string;
}

export const RESOURCE_FIELDS: Readonly<Record<ResourceKind, readonly FormField[]>> = {
  host: [
    { name: "name", label: "Name", control: "text", required: true, help: "Label shown in the console." },
    {
      name: "kind",
      label: "Kind",
      control: "select",
      required: true,
      options: ["ssh", "local"],
      help: "ssh connects with the vault credentials; local is a host entry.",
    },
    { name: "address", label: "Address", control: "text", required: true },
    {
      name: "port",
      label: "Port",
      control: "text",
      inputType: "number",
      required: true,
      help: "1 to 65535.",
    },
    { name: "username", label: "Username", control: "text", required: true },
  ],
  group: [{ name: "name", label: "Group name", control: "text", required: true }],
  key: [
    { name: "name", label: "Key name", control: "text", required: true, help: "The value is never listed." },
    {
      name: "value",
      label: "Key value",
      control: "password",
      inputType: "password",
      required: true,
      help: "Sealed in the vault and cleared from this form after saving.",
    },
  ],
  scriptlet: [
    { name: "name", label: "Scriptlet name", control: "text", required: true },
    {
      name: "mode",
      label: "Mode",
      control: "select",
      required: true,
      options: ["semi-auto", "auto"],
      help: "semi-auto asks for approval; auto writes immediately.",
    },
    {
      name: "body",
      label: "Command body",
      control: "textarea",
      required: true,
      help: "Sent to the pane exactly as written.",
    },
  ],
};

export function emptyValues(kind: ResourceKind): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of RESOURCE_FIELDS[kind]) {
    values[field.name] = field.control === "select" ? (field.options?.[0] ?? "") : "";
  }
  return values;
}

/** Copy only the fields the resource declares; never carry unknown keys. */
export function valuesFromRecord(
  kind: ResourceKind,
  record: Record<string, unknown>,
): Record<string, string> {
  const values = emptyValues(kind);
  for (const field of RESOURCE_FIELDS[kind]) {
    const value = record[field.name];
    if (typeof value === "string" || typeof value === "number") {
      values[field.name] = String(value);
    }
    if (field.name === "value") values.value = "";
  }
  return values;
}

/**
 * Client-side rules in front of the host. Every message is attached to the
 * field, not the form, so the generated renderer can put it inline. The key
 * value is only checked for presence; it never appears in a message.
 */
export function validateResource(
  kind: ResourceKind,
  values: Record<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of RESOURCE_FIELDS[kind]) {
    const value = (values[field.name] ?? "").trim();
    if (field.required && value.length === 0) {
      errors[field.name] =
        field.name === "value" ? "A key value is required" : `${field.label} is required`;
    }
  }
  if (kind === "host" && errors.port === undefined) {
    const port = Number((values.port ?? "").trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.port = "Port must be an integer in 1..65535";
    }
  }
  if (kind === "host" && errors.kind === undefined) {
    if (!["ssh", "local"].includes((values.kind ?? "").trim())) {
      errors.kind = "Kind must be ssh or local";
    }
  }
  if (kind === "scriptlet" && errors.mode === undefined) {
    if (!["semi-auto", "auto"].includes((values.mode ?? "").trim())) {
      errors.mode = "Mode must be semi-auto or auto";
    }
  }
  return errors;
}

/** Trim every value; a textarea keeps its intentional internal newlines. */
export function sanitiseValues(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) out[name] = value.trim();
  return out;
}

/** Shape the authenticated API body for a create request. */
export function createPayload(
  kind: ResourceKind,
  values: Record<string, string>,
): Record<string, unknown> {
  const clean = sanitiseValues(values);
  if (kind === "host") {
    return {
      name: clean.name,
      kind: clean.kind,
      address: clean.address,
      port: Number(clean.port),
      username: clean.username,
    };
  }
  if (kind === "group") return { name: clean.name };
  if (kind === "key") return { name: clean.name, value: clean.value };
  return { name: clean.name, mode: clean.mode, body: values.body === undefined ? "" : values.body };
}

/**
 * Turn a host error body into inline field messages. A duplicate host name is
 * reported on the name field; anything else stays on the form message line.
 * The server message is used as-is and never contains a submitted secret.
 */
export function serverErrors(
  kind: ResourceKind,
  body: Record<string, unknown> | null | undefined,
): { fields: Record<string, string>; form: string | null } {
  const message = typeof body?.message === "string" ? body.message : null;
  const code = typeof body?.code === "string" ? body.code : null;
  if (code === "E_STORE_CONFLICT") {
    const field = kind === "key" ? "name" : "name";
    return { fields: { [field]: message ?? `${kind} already exists` }, form: null };
  }
  return { fields: {}, form: message };
}

export function fieldNameOf(field: FormField): string {
  return field.name;
}

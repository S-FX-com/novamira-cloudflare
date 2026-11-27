// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The tool input schemas, and the one validator that enforces them.
 *
 * A tool declares its arguments once, in a deliberately small subset of JSON
 * Schema (string, boolean, integer, `required`, `additionalProperties: false`).
 * That same object is published in `tools/list` and is what
 * {@link validateArguments} checks a call against, so what a client is told
 * and what the server accepts cannot drift.
 *
 * Validation is strict: unknown arguments are refused (this is what keeps push
 * parameters un-overridable and closes any argv-bridge-shaped hole), strings
 * are trimmed, bounded and free of control characters, integers are checked
 * for range, and defaults are applied here, not by the tool.
 */

import { CliError } from "../errors.js";

export interface StringProperty {
  readonly type: "string";
  readonly description: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly enum?: readonly string[];
  readonly default?: string;
}

export interface BooleanProperty {
  readonly type: "boolean";
  readonly description?: string;
  readonly default?: boolean;
}

export interface IntegerProperty {
  readonly type: "integer";
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly default?: number;
}

export type ToolProperty = StringProperty | BooleanProperty | IntegerProperty;

export interface ToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, ToolProperty>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export type ArgumentValue = string | boolean | number;
export type ValidatedArguments = Readonly<Record<string, ArgumentValue>>;

/** Longest accepted string argument; every real id and name is far shorter. */
export const MAX_STRING_ARGUMENT_CHARS = 512;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

export function objectSchema(
  properties: Readonly<Record<string, ToolProperty>>,
  required: readonly string[] = [],
): ToolInputSchema {
  for (const name of required) {
    if (!(name in properties)) {
      throw new TypeError(`Required argument ${name} has no property.`);
    }
  }
  return { type: "object", properties, required, additionalProperties: false };
}

export function nonEmptyString(description: string): StringProperty {
  return { type: "string", minLength: 1, description };
}

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function usage(message: string): never {
  throw new CliError("usage_error", message);
}

function validateString(
  name: string,
  property: StringProperty,
  value: unknown,
): string {
  if (typeof value !== "string") {
    return usage(`Tool argument ${name} must be a string.`);
  }
  const text = value.trim();
  if (CONTROL_CHARACTERS.test(text)) {
    return usage(`Tool argument ${name} contains control characters.`);
  }
  const maxLength = property.maxLength ?? MAX_STRING_ARGUMENT_CHARS;
  if (text.length > maxLength) {
    return usage(
      `Tool argument ${name} must be at most ${String(maxLength)} characters.`,
    );
  }
  if (text.length < (property.minLength ?? 0)) {
    return usage(
      property.minLength === 1
        ? `Tool argument ${name} must be a non-empty string.`
        : `Tool argument ${name} must be at least ${String(property.minLength)} characters.`,
    );
  }
  if (property.enum !== undefined && !property.enum.includes(text)) {
    return usage(
      `Tool argument ${name} must be one of: ${property.enum.join(", ")}.`,
    );
  }
  return text;
}

function validateInteger(
  name: string,
  property: IntegerProperty,
  value: unknown,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return usage(`Tool argument ${name} must be an integer.`);
  }
  if (property.minimum !== undefined && value < property.minimum) {
    return usage(
      `Tool argument ${name} must be at least ${String(property.minimum)}.`,
    );
  }
  if (property.maximum !== undefined && value > property.maximum) {
    return usage(
      `Tool argument ${name} must be at most ${String(property.maximum)}.`,
    );
  }
  return value;
}

/**
 * Check `raw` (the `arguments` of a `tools/call`) against `schema`.
 *
 * @throws {CliError} `usage_error` naming the argument (never its value).
 * @returns the validated values with defaults applied; only declared keys.
 */
export function validateArguments(
  schema: ToolInputSchema,
  raw: unknown,
): ValidatedArguments {
  if (raw === undefined) {
    return validateArguments(schema, {});
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return usage("Tool arguments must be an object.");
  }
  for (const key of Object.keys(raw)) {
    if (!own(schema.properties, key)) {
      return usage(`Unknown tool argument: ${key.slice(0, 64)}.`);
    }
  }
  const result: Record<string, ArgumentValue> = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const present = own(raw, name);
    const value: unknown = present
      ? (raw as Record<string, unknown>)[name]
      : undefined;
    if (!present || value === undefined) {
      if (schema.required.includes(name)) {
        return usage(`Tool argument ${name} is required.`);
      }
      if (property.default !== undefined) {
        result[name] = property.default;
      }
      continue;
    }
    switch (property.type) {
      case "string":
        result[name] = validateString(name, property, value);
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          return usage(`Tool argument ${name} must be a boolean.`);
        }
        result[name] = value;
        break;
      case "integer":
        result[name] = validateInteger(name, property, value);
        break;
    }
  }
  return result;
}

export function stringArgument(args: ValidatedArguments, name: string): string {
  const value = args[name];
  if (typeof value !== "string") {
    throw new CliError("internal_error", `Argument ${name} is not a string.`);
  }
  return value;
}

export function optionalStringArgument(
  args: ValidatedArguments,
  name: string,
): string | undefined {
  const value = args[name];
  return typeof value === "string" ? value : undefined;
}

export function booleanArgument(
  args: ValidatedArguments,
  name: string,
  fallback: boolean,
): boolean {
  const value = args[name];
  return typeof value === "boolean" ? value : fallback;
}

export function optionalBooleanArgument(
  args: ValidatedArguments,
  name: string,
): boolean | undefined {
  const value = args[name];
  return typeof value === "boolean" ? value : undefined;
}

export function optionalIntegerArgument(
  args: ValidatedArguments,
  name: string,
): number | undefined {
  const value = args[name];
  return typeof value === "number" ? value : undefined;
}

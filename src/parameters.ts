// The parameter parser: turns a query string or a form body into an
// operation's variables, by the types of its arguments. It is the part of
// the REST surface a caller's text reaches first, so it is kept to this one
// file with its limits named here.
//
// What it guards against, and how:
// - Reaching object prototypes: every key must name an argument (or a field
//   of an input object argument), looked up in a Map, and the objects built
//   have no prototype. `__proto__`, `constructor` and the like are refused as
//   unknown parameters unless the schema really declares an argument by that
//   name, and then they are only a key on a prototype-less object.
// - Exhausting the server: the number of pairs is capped before any of them
//   is decoded, and a key can be at most one bracket level deep, so nesting
//   is bounded by the grammar. The text itself is bounded by the URL limit
//   (Node's 16 KiB of headers) or the request body limit.
//
// Values are converted by type and then checked by graphql-js, as any
// request's variables are.
import { getNullableType, isEnumType, isInputObjectType, isLeafType, isListType, isNonNullType, type GraphQLArgument, type GraphQLInputType } from 'graphql';

/** The most `key=value` pairs one query string or form body may hold. */
export const MAX_PARAMETERS = 1000;

/** The longest key (after decoding) quoted back in a refusal. */
const QUOTE_LENGTH = 64;

/**
 * A key: an argument's name, or `argument[field]` for a field of an input
 * object argument, either one optionally followed by `[]` for a list.
 * Names are GraphQL names, so nothing else (dots, deeper brackets) matches.
 */
const KEY = /^([_A-Za-z][_0-9A-Za-z]*)(?:\[([_A-Za-z][_0-9A-Za-z]*)\])?(\[\])?$/;

const INT = /^-?[0-9]+$/;
const FLOAT = /^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** A parameter the parser refuses. Its message is written for the caller. */
export class ParameterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParameterError';
  }
}

function quote(text: string): string {
  return JSON.stringify(text.length > QUOTE_LENGTH ? `${text.slice(0, QUOTE_LENGTH)}…` : text);
}

/** How many pairs `text` holds, counted without decoding any of it. */
function countPairs(text: string): number {
  if (text === '') return 0;
  let count = 1;
  for (let i = text.indexOf('&'); i !== -1; i = text.indexOf('&', i + 1)) count++;
  return count;
}

/**
 * The decoded `key=value` pairs of `text`, `+` as a space. Percent-encoding
 * that isn't valid UTF-8 (`%FF`, `%zz`, a lone `%`) is refused rather than
 * replaced. Empty pairs (`a=1&&b=2`, a trailing `&`) are skipped.
 */
function decodePairs(text: string): [string, string][] {
  const pairs: [string, string][] = [];
  if (text === '') return pairs;
  for (const pair of text.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const rawKey = equals === -1 ? pair : pair.slice(0, equals);
    const rawValue = equals === -1 ? '' : pair.slice(equals + 1);
    const key = decode(rawKey, rawKey);
    pairs.push([key, decode(rawValue, key)]);
  }
  return pairs;
}

function decode(text: string, key: string): string {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    throw new ParameterError(`${quote(key)} holds percent-encoding that isn't valid UTF-8.`);
  }
}

/**
 * Whether an argument of this type can be given as parameters: a scalar or
 * enum, a list of them, or an input object whose fields are all one of those.
 * Anything else (a list of input objects, an input object holding another
 * input object or a list of lists) goes in a JSON body.
 */
export function takesParameters(type: GraphQLInputType): boolean {
  const t = getNullableType(type);
  if (isInputObjectType(t)) return Object.values(t.getFields()).every((field) => isFlat(field.type));
  return isFlat(t);
}

function isFlat(type: GraphQLInputType): boolean {
  const t = getNullableType(type);
  if (isListType(t)) return isLeafType(getNullableType(t.ofType));
  return isLeafType(t);
}

/** The values given for one argument or one field, and the type they are for. */
interface Given {
  type: GraphQLInputType;
  values: string[];
}

/**
 * The variables a query string or form body (`application/x-www-form-urlencoded`)
 * gives for an operation whose arguments are `args`. A missing parameter is
 * left out (not given). Throws a ParameterError for anything it refuses.
 */
export function variablesFromParameters(args: readonly GraphQLArgument[], text: string): Record<string, unknown> {
  if (countPairs(text) > MAX_PARAMETERS) throw new ParameterError(`At most ${MAX_PARAMETERS} parameters are accepted.`);
  const argsByName = new Map(args.map((arg) => [arg.name, arg]));
  const plain = new Map<string, Given>();
  const objects = new Map<string, Map<string, Given>>();

  for (const [key, value] of decodePairs(text)) {
    const match = KEY.exec(key);
    const arg = match ? argsByName.get(match[1]!) : undefined;
    if (!match || !arg) {
      throw new ParameterError(
        `${quote(key)} is not a parameter this operation takes. Input objects deeper than one level, and lists of input objects, go in a JSON body.`,
      );
    }
    const [, name, fieldName, brackets] = match as unknown as [string, string, string | undefined, string | undefined];
    let given: Given;
    if (fieldName === undefined) {
      if (objects.has(name)) throw new ParameterError(`${quote(name)} is an input object: give its fields as ${name}[field].`);
      given = plain.get(name) ?? { type: arg.type, values: [] };
      plain.set(name, given);
    } else {
      const objectType = getNullableType(arg.type);
      if (!isInputObjectType(objectType) || plain.has(name)) {
        throw new ParameterError(`${quote(key)} is not a parameter this operation takes: ${name} is not an input object.`);
      }
      const objectFields = objectType.getFields();
      const field = Object.hasOwn(objectFields, fieldName) ? objectFields[fieldName] : undefined;
      if (!field) throw new ParameterError(`${quote(key)} is not a parameter this operation takes: ${name} has no field ${quote(fieldName)}.`);
      const fields = objects.get(name) ?? new Map<string, Given>();
      objects.set(name, fields);
      given = fields.get(fieldName) ?? { type: field.type, values: [] };
      fields.set(fieldName, given);
    }
    if (brackets && !isListType(getNullableType(given.type))) throw new ParameterError(`${quote(key)}: [] is only for lists.`);
    given.values.push(value);
  }

  const variables: Record<string, unknown> = Object.create(null);
  for (const [name, given] of plain) variables[name] = convert(given, name);
  for (const [name, fields] of objects) {
    const object: Record<string, unknown> = Object.create(null);
    for (const [fieldName, given] of fields) object[fieldName] = convert(given, `${name}[${fieldName}]`);
    variables[name] = object;
  }
  return variables;
}

/** The values given for one argument or field, converted by its type. */
function convert({ type, values }: Given, path: string): unknown {
  const nullable = getNullableType(type);
  if (isListType(nullable)) return values.map((text) => convertOne(nullable.ofType, text, path));
  if (values.length > 1) throw new ParameterError(`${path} takes one value, and was given ${values.length}.`);
  return convertOne(type, values[0]!, path);
}

/** One text value converted by a type that isn't a list. */
function convertOne(type: GraphQLInputType, text: string, path: string): unknown {
  const t = isNonNullType(type) ? type.ofType : type;
  if (isListType(t)) throw new ParameterError(`${path} is a list of lists, which only a JSON body can give.`);
  if (isInputObjectType(t)) {
    throw new ParameterError(`${path} is an input object: give its fields as ${path}[field] (one level deep), or send a JSON body.`);
  }
  if (text === '') {
    if (t.name === 'String') return '';
    throw new ParameterError(`${path} is empty. Leave a parameter out to not give it; only a String may be empty.`);
  }
  if (isEnumType(t)) return text; // matched exactly by graphql-js
  switch (t.name) {
    case 'Int':
      if (!INT.test(text)) throw new ParameterError(`${path} must be a whole number.`);
      return Number(text);
    case 'Float': {
      const number = Number(text);
      if (!FLOAT.test(text) || !Number.isFinite(number)) throw new ParameterError(`${path} must be a number.`);
      return number;
    }
    case 'Boolean':
      if (text === 'true' || text === '1') return true;
      if (text === 'false' || text === '0') return false;
      throw new ParameterError(`${path} must be true, false, 1 or 0.`);
    default:
      // String, ID and custom scalars stay text; graphql-js applies their rules.
      return text;
  }
}

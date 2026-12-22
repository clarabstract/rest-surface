// The OpenAPI 3.1 document, generated once from the schema: every route, its
// parameters and request bodies, and its responses, each declared error
// included. Arguments are described by graphql-input-json-schema; answers by
// the same shape the surface sends.
import { createHash } from 'node:crypto';
import { GraphQLNonNull, getNullableType, isEnumType, isInputObjectType, isListType, isNonNullType, isScalarType, printSchema, type GraphQLArgument, type GraphQLField, type GraphQLSchema } from 'graphql';
import { describeArguments, describeInputType, type JsonSchema } from 'graphql-input-json-schema';
import type { ObjectShape, OperationDescription, ResponseShape } from 'graphql-command-runner';
import { TENANT_HEADER } from 'jwt-tenant-auth';
import { takesParameters } from './parameters.ts';

// The framework scalars' wire forms. On the way in an ID may be uppercase; on
// the way out it is always lowercase, and a date-time is always in UTC.
const ID_IN = { type: 'string', pattern: '^[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}$', description: '26 Crockford base32 characters.' };
const ID_OUT = { type: 'string', pattern: '^[0-7][0-9a-hjkmnp-tv-z]{25}$', description: '26 lowercase Crockford base32 characters.' };
const DATE = { type: 'string', format: 'date', description: 'YYYY-MM-DD.' };
const DECIMAL = { type: 'string', pattern: '^[+-]?[0-9]+(\\.[0-9]+)?$', description: 'A plain decimal, with no exponent.' };

export const INPUT_SCALARS: Record<string, JsonSchema> = {
  ID: ID_IN,
  Date: DATE,
  DateTime: { type: 'string', format: 'date-time', description: 'An RFC 3339 timestamp with an offset.' },
  Decimal: DECIMAL,
  Cursor: { type: 'string' },
};

const OUTPUT_SCALARS: Record<string, JsonSchema> = {
  ...INPUT_SCALARS,
  ID: ID_OUT,
  DateTime: { type: 'string', format: 'date-time', description: 'An RFC 3339 timestamp in UTC.' },
  Decimal: { ...DECIMAL, pattern: '^-?[0-9]+(\\.[0-9]+)?$' },
};

const BUILT_IN_SCALARS = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);

/**
 * The framework's scalars, and each scalar the service's schema declares as any string: the runner checks
 * none of such a scalar's own rules, and sends it as the handler gave it.
 */
function scalarsOf(schema: GraphQLSchema, framework: Record<string, JsonSchema>): Record<string, JsonSchema> {
  const scalars = { ...framework };
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isScalarType(type) || BUILT_IN_SCALARS.has(type.name) || Object.hasOwn(scalars, type.name)) continue;
    scalars[type.name] = type.description ? { type: 'string', description: type.description } : { type: 'string' };
  }
  return scalars;
}

const ERROR_BODY: JsonSchema = {
  type: 'object',
  properties: {
    errors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          __typename: { type: 'string', description: 'The declared error type, when the error is one.' },
        },
        required: ['message'],
      },
    },
  },
  required: ['errors'],
};

/** The routes' common refusals, each with the error body. */
const COMMON_RESPONSES: Record<string, string> = {
  '400': 'Bad input: a parameter or body the operation can\'t take, arguments its handler refused, a malformed Tenant-Id, or no Tenant-Id from a token that marks no default tenant and lists several (or one left after a tenant listed twice in different case was dropped).',
  '401': 'No valid bearer token.',
  '403': 'The caller may not run this operation in this tenant, or the token lacks the scope it needs.',
  '405': 'A method the route doesn\'t answer.',
  '406': 'An Accept header that rules out application/json.',
  '413': 'A request body over the limit.',
  '415': 'A request body that is neither JSON nor form-encoded UTF-8, or is compressed (any Content-Encoding but identity, or any Transfer-Encoding but chunked alone).',
  '500': 'An unexpected failure. Nothing about it is sent.',
};

function nullable(schema: JsonSchema, isNullable: boolean): JsonSchema {
  return isNullable ? { anyOf: [schema, { type: 'null' }] } : schema;
}

/** The JSON Schema of an answer of this shape. */
export function shapeSchema(schema: GraphQLSchema, shape: ResponseShape): JsonSchema {
  switch (shape.kind) {
    case 'scalar':
    case 'enum': {
      const type = schema.getType(shape.type);
      if (!isScalarType(type) && !isEnumType(type)) throw new TypeError(`The REST surface can't start: the schema has no ${shape.kind} ${shape.type}`);
      // Described as non-null, so the only null is the one nullable() adds.
      return nullable(describeInputType(new GraphQLNonNull(type), { scalars: scalarsOf(schema, OUTPUT_SCALARS) }), shape.nullable);
    }
    case 'link':
      return nullable({ ...ID_OUT, description: `The ID of the linked ${shape.type}.` }, shape.nullable);
    case 'list':
      return nullable({ type: 'array', items: shapeSchema(schema, shape.item) }, shape.nullable);
    case 'object':
      return nullable(objectSchema(schema, shape), shape.nullable);
    case 'errors':
      return nullable({ type: 'array', items: { oneOf: shape.members.map((member) => objectSchema(schema, member, member.type)) } }, shape.nullable);
  }
}

/** An object's schema: its fields in schema order, and `__typename` first for a declared error. */
function objectSchema(schema: GraphQLSchema, shape: ObjectShape, typename?: string): JsonSchema {
  const properties: Record<string, JsonSchema> = typename === undefined ? {} : { __typename: { const: typename } };
  for (const field of shape.fields) properties[field.name] = shapeSchema(schema, field.shape);
  const result: JsonSchema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
  const description = schema.getType(shape.type)?.description;
  return description ? { ...result, description } : result;
}

function json(schema: JsonSchema) {
  return { 'application/json': { schema } };
}

export interface DescribedOperation {
  info: OperationDescription;
  field: GraphQLField<unknown, unknown>;
  path: string;
  /** It returns one nullable value, and null is answered as not found. */
  nullIsNotFound: boolean;
}

/** The type names of the declared errors a payload shape can carry in its `errors` list. */
function declaredErrorNames(shape: ResponseShape): string[] {
  if (shape.kind !== 'object') return [];
  const errors = shape.fields.find((field) => field.name === 'errors')?.shape;
  return errors?.kind === 'errors' ? errors.members.map((member) => member.type) : [];
}

function responsesFor(schema: GraphQLSchema, { info, nullIsNotFound }: DescribedOperation) {
  const shape = info.responseShape;
  const answer = shapeSchema(schema, shape);
  const declared = declaredErrorNames(shape);
  const others = declared.filter((name) => name !== 'NotFound');
  const responses: Record<string, unknown> = { '200': { description: 'The operation\'s result.', content: json(answer) } };
  if (nullIsNotFound || declared.includes('NotFound')) {
    // A null entity is answered as the NotFound error; a payload carrying NotFound is sent as it is.
    const notFound = declared.includes('NotFound') ? (nullIsNotFound ? { anyOf: [answer, ERROR_BODY] } : answer) : ERROR_BODY;
    responses['404'] = { description: 'Not found: nothing was found in this tenant (`NotFound`).', content: json(notFound) };
  }
  if (others.length) {
    responses['409'] = {
      description: `A declared error, named by \`__typename\` in the payload's \`errors\`: ${others.join(', ')}.`,
      content: json(answer),
    };
  }
  for (const status of Object.keys(COMMON_RESPONSES)) responses[status] = { $ref: `#/components/responses/${status}` };
  return responses;
}

/**
 * The arguments' schema as a query string or form body can carry them: only
 * the arguments the parameter parser takes (see takesParameters), none
 * nullable, since a parameter can't say null.
 */
function parameterSchema(field: GraphQLField<unknown, unknown>, body: JsonSchema): { properties: Record<string, JsonSchema>; required: string[] } {
  const all = (body['properties'] ?? {}) as Record<string, JsonSchema>;
  const names = field.args.filter((arg) => takesParameters(arg.type)).map((arg) => arg.name);
  const properties = Object.fromEntries(
    names.map((name) => {
      const schema = all[name]!;
      const anyOf = schema['anyOf'] as JsonSchema[] | undefined;
      return [name, anyOf?.length === 2 && anyOf[1]!['type'] === 'null' ? anyOf[0]! : schema];
    }),
  );
  return { properties, required: ((body['required'] ?? []) as string[]).filter((name) => names.includes(name)) };
}

/** The arguments only a JSON body can give, and a sentence saying so (empty when there are none). */
export function jsonOnlyNote(field: GraphQLField<unknown, unknown>): string {
  const names = field.args.filter((arg) => !takesParameters(arg.type)).map((arg) => arg.name);
  if (names.length === 0) return '';
  const required = field.args.filter((arg) => names.includes(arg.name) && isNonNullType(arg.type) && arg.defaultValue === undefined);
  return (
    `Only a JSON body (POST, application/json) can give ${names.join(', ')}: a query string or form body can't carry ${names.length > 1 ? 'them' : 'it'}.` +
    (required.length ? ` Since ${required.map((a) => a.name).join(', ')} is required, this operation can only be called that way.` : '')
  );
}

function styleOf(arg: GraphQLArgument): string {
  return isInputObjectType(getNullableType(arg.type)) ? 'deepObject' : 'form';
}

/** A query parameter for each argument the parser takes: lists as repeated keys, input objects as `name[field]`. */
function queryParameters(field: GraphQLField<unknown, unknown>, body: JsonSchema) {
  const { properties, required } = parameterSchema(field, body);
  return field.args
    .filter((arg) => Object.hasOwn(properties, arg.name))
    .map((arg) => ({
      name: arg.name,
      in: 'query',
      required: required.includes(arg.name),
      ...(arg.description ? { description: arg.description } : {}),
      schema: properties[arg.name],
      style: styleOf(arg),
      explode: true,
    }));
}

function requestBody(field: GraphQLField<unknown, unknown>, body: JsonSchema) {
  const { properties, required } = parameterSchema(field, body);
  const encoding = Object.fromEntries(
    field.args
      .filter((arg) => Object.hasOwn(properties, arg.name) && (isInputObjectType(getNullableType(arg.type)) || isListType(getNullableType(arg.type))))
      .map((arg) => [arg.name, { style: styleOf(arg), explode: true }]),
  );
  const note = jsonOnlyNote(field);
  return {
    required: ((body['required'] ?? []) as string[]).length > 0,
    content: {
      'application/json': { schema: body },
      'application/x-www-form-urlencoded': {
        schema: {
          type: 'object',
          properties,
          ...(required.length ? { required } : {}),
          additionalProperties: false,
          ...(note ? { description: note } : {}),
        },
        ...(Object.keys(encoding).length ? { encoding } : {}),
      },
    },
  };
}

/** The OpenAPI 3.1 document for the given operations. */
export function openApiDocument(schema: GraphQLSchema, serviceName: string, description: string | null, operations: readonly DescribedOperation[]): JsonSchema {
  const paths: Record<string, unknown> = {};
  for (const op of operations) {
    const body = describeArguments(op.field, { scalars: scalarsOf(schema, INPUT_SCALARS) });
    const common = {
      ...(op.info.description ? { description: op.info.description } : {}),
      responses: responsesFor(schema, op),
    };
    const tenant = { $ref: '#/components/parameters/TenantId' };
    const item: Record<string, unknown> = {};
    if (op.info.kind === 'query') {
      const note = jsonOnlyNote(op.field);
      const description = [op.info.description, note].filter(Boolean).join('\n\n');
      item['get'] = {
        operationId: op.info.name,
        parameters: [tenant, ...queryParameters(op.field, body)],
        ...common,
        ...(description ? { description } : {}),
      };
    }
    item['post'] = {
      operationId: op.info.kind === 'query' ? `${op.info.name}.post` : op.info.name,
      parameters: [tenant],
      requestBody: requestBody(op.field, body),
      ...common,
    };
    paths[op.path] = item;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: serviceName,
      // Changes whenever the schema does.
      version: createHash('sha256').update(printSchema(schema)).digest('hex').slice(0, 12),
      ...(description ? { description } : {}),
    },
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      parameters: {
        TenantId: {
          name: TENANT_HEADER,
          in: 'header',
          required: false,
          description:
            'The tenant the request is for. Left out, the token\'s default tenant, or else the only one it lists. A token that marks no default and lists several, or lists one after another listed twice in different case was dropped, must name one here, or the request is refused as bad input (400).',
          schema: { type: 'string' },
        },
      },
      responses: Object.fromEntries(
        Object.entries(COMMON_RESPONSES).map(([status, description]) => [
          status,
          {
            description,
            ...(status === '401' ? { headers: { 'WWW-Authenticate': { description: 'Always `Bearer`.', schema: { type: 'string', const: 'Bearer' } } } } : {}),
            content: json(ERROR_BODY),
          },
        ]),
      ),
    },
  };
}

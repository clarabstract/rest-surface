// The OpenAPI 3.1 document, generated once from the schema: every route, its
// parameters and request bodies, and its responses, each declared error
// included. Arguments are described by graphql-input-json-schema; answers by
// the same shape the surface sends.
import { createHash } from 'node:crypto';
import { getNullableType, isInputObjectType, isListType, printSchema, type GraphQLField, type GraphQLSchema } from 'graphql';
import { describeArguments, describeInputType, type JsonSchema } from 'graphql-input-json-schema';
import type { OperationInfo } from 'graphql-command-runner';
import { declaredErrorNames, type Shape } from './response-shape.ts';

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
  '400': 'Bad input: a parameter or body the operation can\'t take, or arguments its handler refused.',
  '401': 'No valid bearer token.',
  '403': 'The caller may not run this operation in this tenant, or the token lacks the scope it needs.',
  '405': 'A method the route doesn\'t answer.',
  '406': 'An Accept header that rules out application/json.',
  '413': 'A request body over the limit.',
  '415': 'A request body that is neither JSON nor form-encoded UTF-8.',
  '500': 'An unexpected failure. Nothing about it is sent.',
};

function nullable(schema: JsonSchema, isNullable: boolean): JsonSchema {
  return isNullable ? { anyOf: [schema, { type: 'null' }] } : schema;
}

/** The JSON Schema of an answer of this shape. */
export function shapeSchema(shape: Shape): JsonSchema {
  switch (shape.kind) {
    case 'leaf':
      return nullable(describeInputType(shape.type, { scalars: OUTPUT_SCALARS }), shape.nullable);
    case 'typename':
      return { const: shape.name };
    case 'link':
      return nullable({ ...ID_OUT, description: `The ID of the linked ${shape.type.name}.` }, shape.nullable);
    case 'list':
      return nullable({ type: 'array', items: shapeSchema(shape.item) }, shape.nullable);
    case 'object': {
      const properties = Object.fromEntries(shape.fields.map(([key, field]) => [key, shapeSchema(field)]));
      const schema = { type: 'object', properties, required: shape.fields.map(([key]) => key), additionalProperties: false };
      return nullable(shape.type.description ? { ...schema, description: shape.type.description } : schema, shape.nullable);
    }
    case 'abstract':
      return nullable({ oneOf: [...shape.members.values()].map((member) => shapeSchema({ ...member, nullable: false })) }, shape.nullable);
  }
}

function json(schema: JsonSchema) {
  return { 'application/json': { schema } };
}

export interface DescribedOperation {
  info: OperationInfo;
  field: GraphQLField<unknown, unknown>;
  shape: Shape;
  path: string;
}

function responsesFor({ shape }: DescribedOperation) {
  const answer = shapeSchema(shape);
  const declared = declaredErrorNames(shape);
  const others = declared.filter((name) => name !== 'NotFound');
  const responses: Record<string, unknown> = { '200': { description: 'The operation\'s result.', content: json(answer) } };
  if (shape.nullable || declared.includes('NotFound')) {
    // A null result is answered as the NotFound error; a payload carrying NotFound is sent as it is.
    const notFound = declared.includes('NotFound') ? (shape.nullable ? { anyOf: [answer, ERROR_BODY] } : answer) : ERROR_BODY;
    responses['404'] = { description: 'Not found: nothing in this tenant has that ID (`NotFound`).', content: json(notFound) };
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

/** A query parameter for each argument: lists as repeated keys, input objects as `name[field]`. */
function queryParameters(field: GraphQLField<unknown, unknown>, body: JsonSchema) {
  const properties = (body['properties'] ?? {}) as Record<string, JsonSchema>;
  const required = new Set((body['required'] ?? []) as string[]);
  return field.args.map((arg) => {
    let schema = properties[arg.name]!;
    // A query string can't say null: a nullable argument is one left out.
    const anyOf = schema['anyOf'] as JsonSchema[] | undefined;
    if (anyOf?.length === 2 && (anyOf[1] as JsonSchema)['type'] === 'null') schema = anyOf[0]!;
    const isObject = isInputObjectType(getNullableType(arg.type));
    return {
      name: arg.name,
      in: 'query',
      required: required.has(arg.name),
      ...(arg.description ? { description: arg.description } : {}),
      schema,
      style: isObject ? 'deepObject' : 'form',
      explode: true,
    };
  });
}

function requestBody(field: GraphQLField<unknown, unknown>, body: JsonSchema) {
  const encoding = Object.fromEntries(
    field.args
      .filter((arg) => isInputObjectType(getNullableType(arg.type)) || isListType(getNullableType(arg.type)))
      .map((arg) => [arg.name, { style: isInputObjectType(getNullableType(arg.type)) ? 'deepObject' : 'form', explode: true }]),
  );
  return {
    required: ((body['required'] ?? []) as string[]).length > 0,
    content: {
      'application/json': { schema: body },
      'application/x-www-form-urlencoded': {
        schema: body,
        ...(Object.keys(encoding).length ? { encoding } : {}),
      },
    },
  };
}

/** The OpenAPI 3.1 document for the given operations. */
export function openApiDocument(schema: GraphQLSchema, serviceName: string, operations: readonly DescribedOperation[]): JsonSchema {
  const paths: Record<string, unknown> = {};
  for (const op of operations) {
    const body = describeArguments(op.field, { scalars: INPUT_SCALARS });
    const common = {
      ...(op.info.description ? { description: op.info.description } : {}),
      responses: responsesFor(op),
    };
    const tenant = { $ref: '#/components/parameters/TenantId' };
    const item: Record<string, unknown> = {};
    if (op.info.kind === 'query') {
      item['get'] = { operationId: op.info.name, parameters: [tenant, ...queryParameters(op.field, body)], ...common };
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
      ...(schema.description ? { description: schema.description } : {}),
    },
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      parameters: {
        TenantId: {
          name: 'Tenant-Id',
          in: 'header',
          required: false,
          description: 'The tenant the request is for. Left out, the token\'s default tenant, or its only one.',
          schema: { type: 'string' },
        },
      },
      responses: Object.fromEntries(
        Object.entries(COMMON_RESPONSES).map(([status, description]) => [status, { description, content: json(ERROR_BODY) }]),
      ),
    },
  };
}

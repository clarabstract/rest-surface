// The OpenAPI document against the parser and the answers it describes,
// with a stand-in runner (no database): the document is built from the
// schema and the response documents alone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describeService } from 'graphql-command-runner';
import { createRestSurface, variablesFromParameters, type Runner } from '../../src/index.ts';

const service = describeService({
  name: 'test',
  entitySpecs: [],
  schema: `
    """The service the OpenAPI tests describe."""
    schema { query: Query }
    enum Role { MEMBER }
    """An email address, as the service writes it."""
    scalar Email
    enum Colour { RED BLUE }
    input Inner { depth: Int }
    input Flat { min: Int, name: String!, colours: [Colour!], ratio: Float, flag: Boolean }
    input Nested { min: Int, inner: Inner }
    type Item @spec(path: "value-types.item") { name: String!, note: String, tags: [String!]!, maybe: [Int!], count: Int! }
    type Query {
      search(text: String!, count: Int, flag: Boolean, colour: Colour, tags: [String!], flat: Flat, nested: Nested, filters: [Flat!]): [Item!]! @allow(roles: [MEMBER])
      needsFilters(filters: [Flat!]!): String @allow(roles: [MEMBER])
      shout(text: String!): String! @allow(roles: [MEMBER])
      contact(email: Email!): Email @allow(roles: [MEMBER])
    }
  `,
});
const schema = service.schema;
const runner: Runner = { service, execute: async () => ({ outcome: 'internal', message: 'Unexpected error.', response: {} }) };
const surface = createRestSurface({
  runner,
  authenticate: async () => ({ ok: false, outcome: 'unauthenticated', message: 'no' }),
});
const doc = surface.openApi as any;
const argsOf = (name: string) => schema.getQueryType()!.getFields()[name]!.args;
const NAMES = ['search', 'needsFilters', 'shout', 'contact'];

/** A value of a leaf schema, as parameter text. */
function sample(schema: any): string {
  if (schema.enum) return schema.enum[0];
  const byType: Record<string, string> = { integer: '1', number: '1.5', boolean: 'true', string: 'x' };
  assert.ok(byType[schema.type], `a leaf schema: ${JSON.stringify(schema)}`);
  return byType[schema.type]!;
}

/** Pairs for one described parameter, in every spelling: every field of an object, a list both ways. */
function pairs(name: string, schema: any, style: string): string[] {
  if (style === 'deepObject') {
    assert.equal(schema.type, 'object', name);
    return Object.entries(schema.properties).flatMap(([field, fieldSchema]: [string, any]) => {
      const s = fieldSchema.anyOf ? fieldSchema.anyOf[0] : fieldSchema;
      return s.type === 'array' ? [`${name}[${field}]=${sample(s.items)}`, `${name}[${field}][]=${sample(s.items)}`] : [`${name}[${field}]=${sample(s)}`];
    });
  }
  if (schema.type === 'array') return [`${name}=${sample(schema.items)}`, `${name}[]=${sample(schema.items)}`];
  return [`${name}=${sample(schema)}`];
}

describe('the OpenAPI document describes exactly what the parser takes', () => {
  it('takes every GET parameter it describes, in every spelling', () => {
    for (const name of NAMES) {
      const params = doc.paths[`/api/${name}`].get.parameters.filter((p: any) => p.in === 'query');
      const text = params.flatMap((p: any) => pairs(p.name, p.schema, p.style)).join('&');
      assert.doesNotThrow(() => variablesFromParameters(argsOf(name), text), `${name}: ${text}`);
    }
  });

  it('takes every form field it describes', () => {
    for (const name of NAMES) {
      const form = doc.paths[`/api/${name}`].post.requestBody.content['application/x-www-form-urlencoded'];
      const text = Object.entries(form.schema.properties)
        .flatMap(([field, s]: [string, any]) => pairs(field, s, form.encoding?.[field]?.style ?? 'form'))
        .join('&');
      assert.doesNotThrow(() => variablesFromParameters(argsOf(name), text), `${name}: ${text}`);
    }
  });

  it('leaves out arguments only a JSON body can give, and says so', () => {
    const search = doc.paths['/api/search'];
    const described = ['text', 'count', 'flag', 'colour', 'tags', 'flat'];
    assert.deepEqual(search.get.parameters.filter((p: any) => p.in === 'query').map((p: any) => p.name), described);
    assert.match(search.get.description, /Only a JSON body .* can give nested, filters/);
    const form = search.post.requestBody.content['application/x-www-form-urlencoded'].schema;
    assert.deepEqual(Object.keys(form.properties), described);
    assert.match(form.description, /nested, filters/);
    assert.ok(search.post.requestBody.content['application/json'].schema.properties.filters, 'the JSON body still takes them');
    // And the parser does refuse what was left out.
    for (const text of ['text=a&filters[0][name]=x', 'text=a&filters[name]=x', 'text=a&nested[inner][depth]=1', 'text=a&nested[inner]=1']) {
      assert.throws(() => variablesFromParameters(argsOf('search'), text), text);
    }
    assert.match(doc.paths['/api/needsFilters'].get.description, /can only be called that way/);
    assert.equal(doc.paths['/api/shout'].get.description, undefined);
  });
});

describe('the OpenAPI document describes answers', () => {
  it('takes its title and description from the service by default', () => {
    assert.equal(doc.info.title, 'test');
    assert.equal(doc.info.description, 'The service the OpenAPI tests describe.');
  });

  it('describes a scalar the service declares as any string, in arguments and answers', () => {
    const contact = doc.paths['/api/contact'].get;
    assert.deepEqual(contact.parameters.find((p: any) => p.name === 'email').schema, { type: 'string', description: 'An email address, as the service writes it.' });
    assert.deepEqual(contact.responses['200'].content['application/json'].schema, {
      anyOf: [{ type: 'string', description: 'An email address, as the service writes it.' }, { type: 'null' }],
    });
  });

  it('says a 401 carries WWW-Authenticate: Bearer', () => {
    assert.equal(doc.components.responses['401'].headers['WWW-Authenticate'].schema.const, 'Bearer');
  });

  it('makes only nullable fields and list items nullable', () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const shout = doc.paths['/api/shout'].get.responses['200'].content['application/json'].schema;
    assert.deepEqual(shout, { type: 'string' });
    const search = doc.paths['/api/search'].get.responses['200'].content['application/json'].schema;
    const item = search.items;
    assert.deepEqual(item.properties.name, { type: 'string' });
    assert.deepEqual(item.properties.note, { anyOf: [{ type: 'string' }, { type: 'null' }] });
    assert.deepEqual(item.properties.tags, { type: 'array', items: { type: 'string' } });
    assert.deepEqual(item.properties.maybe.anyOf[1], { type: 'null' });
    assert.equal(item.properties.maybe.anyOf[0].items.type, 'integer');
    const good = { name: 'a', note: null, tags: ['x'], maybe: null, count: 1 };
    assert.ok(ajv.validate(search, [good]), ajv.errorsText());
    for (const bad of [[{ ...good, name: null }], [{ ...good, tags: [null] }], [{ ...good, count: null }], [{ ...good, maybe: [null] }], [null]]) {
      assert.equal(ajv.validate(search, bad), false, JSON.stringify(bad));
    }
    assert.equal(ajv.validate(shout, null), false);
  });
});

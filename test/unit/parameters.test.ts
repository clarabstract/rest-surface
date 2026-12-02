import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from 'graphql';
import { MAX_PARAMETERS, ParameterError, acceptsJson, variablesFromParameters } from '../../src/index.ts';

const schema = buildSchema(`
  scalar Date
  enum Colour { RED BLUE }
  input Inner { depth: Int }
  input Filter { min: Int, name: String, colours: [Colour!], inner: Inner }
  type Query {
    op(
      text: String, count: Int, ratio: Float, flag: Boolean, colour: Colour, day: Date, id: ID,
      tags: [String!], counts: [Int!], filter: Filter, filters: [Filter!], grid: [[Int!]!]
      constructor: String
    ): String
  }
`);
const args = schema.getQueryType()!.getFields()['op']!.args;
const parse = (text: string) => ({ ...variablesFromParameters(args, text) });
const refused = (text: string, pattern?: RegExp) => assert.throws(() => variablesFromParameters(args, text), (error: any) => {
  assert.ok(error instanceof ParameterError, `refused as a ParameterError: ${String(error)}`);
  if (pattern) assert.match(error.message, pattern);
  return true;
});

describe('converting parameters by type', () => {
  it('converts Int and Float to numbers', () => {
    assert.deepEqual(parse('count=-12&ratio=1.5e3'), { count: -12, ratio: 1500 });
    assert.deepEqual(parse('ratio=.5'), { ratio: 0.5 });
    refused('count=1.5', /whole number/);
    refused('count=twelve');
    refused('count=0x10');
    refused('ratio=NaN');
    refused('ratio=Infinity');
    refused('ratio=1e999');
  });

  it('takes Boolean from true, false, 1 and 0 only', () => {
    assert.deepEqual(parse('flag=true'), { flag: true });
    assert.deepEqual(parse('flag=1'), { flag: true });
    assert.deepEqual(parse('flag=false'), { flag: false });
    assert.deepEqual(parse('flag=0'), { flag: false });
    for (const text of ['flag=yes', 'flag=TRUE', 'flag=on', 'flag=2']) refused(text);
  });

  it('passes enums by their exact value, for graphql-js to match', () => {
    assert.deepEqual(parse('colour=RED'), { colour: 'RED' });
    assert.deepEqual(parse('colour=red'), { colour: 'red' }); // graphql-js refuses it
  });

  it('keeps String, ID and custom scalars as text, decoded', () => {
    assert.deepEqual(parse('text=a+b%26c&day=2026-12-02&id=01ABC'), { text: 'a b&c', day: '2026-12-02', id: '01ABC' });
  });

  it('builds lists from repeated keys or []', () => {
    assert.deepEqual(parse('tags=a&tags=b'), { tags: ['a', 'b'] });
    assert.deepEqual(parse('tags[]=a&tags[]=b&counts[]=1&counts=2'), { tags: ['a', 'b'], counts: [1, 2] });
    assert.deepEqual(parse('tags=one'), { tags: ['one'] });
  });

  it('builds input objects from bracket paths one level deep', () => {
    const { filter } = parse('filter[min]=3&filter[name]=x&filter[colours]=RED&filter[colours][]=BLUE') as { filter: object };
    assert.deepEqual({ ...filter }, { min: 3, name: 'x', colours: ['RED', 'BLUE'] });
    assert.equal(Object.getPrototypeOf(filter), null, 'built with no prototype');
    refused('filter[inner][depth]=1', /JSON body/);
    refused('filter[inner]=1', /input object/);
    refused('filter=1', /input object/);
    refused('filters[min]=1', /not an input object/);
    refused('filter[nope]=1', /no field/);
    refused('filter[min]=1&filter=2');
    refused('grid=1', /list of lists/);
  });

  it('leaves a missing parameter out, and takes an empty one as an empty String only', () => {
    assert.deepEqual(parse(''), {});
    assert.deepEqual(parse('text='), { text: '' });
    assert.deepEqual(parse('tags='), { tags: [''] });
    for (const text of ['count=', 'ratio=', 'flag=', 'colour=', 'day=', 'id=', 'counts=', 'filter[min]=']) refused(text, /empty/);
  });

  it('refuses a parameter given twice for a single value, and [] for a non-list', () => {
    refused('count=1&count=2', /one value/);
    refused('count[]=1', /only for lists/);
  });

  it('refuses unknown and malformed keys', () => {
    for (const text of ['nope=1', 'text.x=1', 'text[]x=1', '[x]=1', 'text[a]=1', 'count[a][b]=1', '%00=1']) refused(text, /not a parameter/);
  });

  it("can't reach object prototypes", () => {
    for (const text of ['__proto__=x', '__proto__[polluted]=1', 'filter[__proto__]=1', 'filter[constructor]=1', 'toString=1', 'hasOwnProperty=1', '__proto__%5Bpolluted%5D=1']) {
      refused(text);
    }
    // An argument really named `constructor` is only a key on an object with no prototype.
    const variables = variablesFromParameters(args, 'constructor=x');
    assert.equal(Object.getPrototypeOf(variables), null);
    assert.equal(variables['constructor'], 'x');
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('refuses more than MAX_PARAMETERS pairs before decoding any of them', () => {
    assert.equal((parse(Array.from({ length: MAX_PARAMETERS }, () => 'tags=a').join('&'))['tags'] as unknown[]).length, MAX_PARAMETERS);
    refused(Array.from({ length: MAX_PARAMETERS + 1 }, () => 'tags=a').join('&'), /At most/);
    refused('&'.repeat(MAX_PARAMETERS), /At most/);
  });

  it('refuses percent-encoding that is not valid UTF-8, rather than replacing it', () => {
    for (const text of ['text=%FF', 'text=%zz', 'text=%', 'text=a%E2%82', '%FF=1', 'tags=ok&tags=%C0%AF']) refused(text, /UTF-8/);
    assert.deepEqual(parse('text=%E2%82%AC+x%2B'), { text: '€ x+' });
  });

  it('quotes at most a short piece of a key back', () => {
    refused(`${'x'.repeat(5000)}=1`, /^"x{64}…"/);
  });
});

describe('the Accept header', () => {
  it('lets the answer be JSON when absent, or when the most specific range covering JSON has q above 0', () => {
    for (const header of [undefined, '', 'application/json', '*/*', 'application/*', 'text/html, application/json;q=0.1', 'application/json; charset=utf-8']) {
      assert.equal(acceptsJson(header), true, String(header));
    }
    for (const header of ['text/html', 'application/xml', 'application/json;q=0', '*/*;q=0', 'application/json;q=0, */*', 'application/json;q=abc']) {
      assert.equal(acceptsJson(header), false, header);
    }
  });
});

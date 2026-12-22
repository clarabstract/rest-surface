# rest-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> unit tests and tests over HTTP against a real PostgreSQL 18, but treat it as
> unaudited: this is where the token check is enforced for REST, and its
> parameter parser is the first code a caller's text reaches. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

The REST surface of a service: one HTTP route per operation of its GraphQL
schema, an OpenAPI 3.1 document describing them, the token check before a
route is found or a body is read, and a request body limit. It runs every
operation through [graphql-command-runner](../graphql-command-runner)'s
`execute`, with the operation's generated response document, and verifies
no tokens itself: `authenticate` comes from [jwt-tenant-auth](../jwt-tenant-auth).
Node's built-in `http` only; no HTTP framework, no query-string library.

## Mounting it

```ts
import { createRestSurface } from 'rest-surface';

const rest = createRestSurface({
  runner,                                  // from createCommandRunner
  authenticate: tokenCheck.authenticate,   // from createTokenCheck
  serviceName: 'media-wishlist',           // the OpenAPI document's title; the service's name by default
  maxRequestBodySize: 1024 * 1024,         // the default
  logger,                                  // { error, warn }; console by default; one that throws is ignored
});

// rest.pathPrefix is '/api/': the router sends every path under it here, and
// the surface checks the token before it looks the route up, so an unknown
// /api/ path is refused exactly like a known one. In the host it is a mount:
mounts.push(rest);
// And, as for every surface, the server's `checkContinue` goes to the router,
// so only the surface sends `100 Continue`, after the token check.
```

```ts
function createRestSurface(options: RestSurfaceOptions): RestSurface;

interface RestSurfaceOptions {
  runner: Pick<CommandRunner, 'service' | 'execute'>;
  authenticate: TokenCheck['authenticate'];   // jwt-tenant-auth 0.2
  serviceName?: string;
  maxRequestBodySize?: number;
  logger?: Logger;                            // jwt-tenant-auth's FailureLogger: { error, warn }
}

interface RestSurface {
  readonly pathPrefix: string;            // '/api/'
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
  readonly openApi: Readonly<Record<string, unknown>>;
}
```

It throws a `TypeError` naming every problem with the options, and
graphql-input-json-schema's error for an argument it can't describe (a
recursive input type), so a service that can't be described doesn't start. A
scalar the service declares itself is described as any string, as the runner
treats it.

## Exports

| Name | What it is |
| --- | --- |
| `createRestSurface(options)` | Above |
| `PATH_PREFIX` | `'/api/'` |
| `OPENAPI_PATH` | `'/api/openapi.json'` |
| `INTERNAL_MESSAGE` | `'Unexpected error.'`, the one message a 500 carries |
| `Authenticate`, `Logger`, `Runner`, `RestSurface`, `RestSurfaceOptions` | Types |
| `variablesFromParameters(args, text)`, `ParameterError`, `MAX_PARAMETERS` | The parameter parser and its limit |

## Routes

- `/api/<operation>` for each query and mutation, named exactly after it.
- A **query** answers `GET`, with its arguments in the query string, and
  `POST`, with them in the body (for inputs too deep for a query string).
  It runs read-only either way.
- A **mutation** answers `POST` only.
- `GET /api/openapi.json`: the OpenAPI document. Like every route, it refuses
  an `Accept` that rules out `application/json` (406). It needs a token like any
  route: only the host's login discovery document is served without one.
- Every answer to a `GET` carries `Cache-Control: private`.

## Parameters

Query strings and form bodies (`application/x-www-form-urlencoded`) are
split on `&` and `=`, `+` read as a space and percent-decoded strictly (`%FF`, `%zz` or a lone `%` is bad input, never a replacement character), then converted by the types of the
operation's arguments (`src/parameters.ts`):

| Argument type | From |
| --- | --- |
| `Int` | `-?[0-9]+`, as a number (graphql-js then checks the 32-bit range) |
| `Float` | a decimal number, exponent allowed, finite |
| `Boolean` | `true`, `false`, `1`, `0` |
| enum | its exact value name |
| `String`, `ID`, `Date`, `DateTime`, `Decimal`, other scalars | the text, which the runner checks |
| list | repeated keys (`tags=a&tags=b`) or `tags[]=a`; one key gives a one-item list |
| input object | bracket paths one level deep: `filter[min]=3&filter[colours]=RED` |

- A missing parameter means not given. An empty one is `''` for a `String`
  and bad input for anything else. Explicit null needs a JSON body.
- Bad input (400): a key that isn't an argument or a field of one, anything
  deeper than one bracket level, a list of input objects or of lists, a
  repeated key for a single value, `[]` on a non-list, a malformed number or
  Boolean.
- **Limits:** at most `MAX_PARAMETERS` (1000) pairs, counted before any is
  decoded. Every key must name an argument (looked up in a `Map`) or one of
  its fields (`Object.hasOwn`), so `__proto__`, `constructor` and the like
  are unknown parameters unless the schema declares them; the objects built
  have no prototype. Nesting is bounded by the key grammar. The text is
  bounded by Node's 16 KiB header limit or the body limit.

A **JSON body** (`application/json`, UTF-8) must be an object whose keys are
all arguments of the operation; it is passed as it is, explicit nulls
included, for graphql-js to check. An empty POST body means no arguments. A
POST's arguments come from its body only: a query string on a POST is bad
input, as is a body on a GET.

The idempotency key is an ordinary argument, `idempotencyKey`, which the
runner adds to every mutation not declared idempotent.

## Answers

Every answer is `application/json; charset=utf-8`.

| Outcome | Status | Body |
| --- | --- | --- |
| Success | 200 | the operation's result: its generated response, each link to another entity as the bare ID (a list of links as a list of IDs) |
| A declared error in the payload | 409, or 404 for `NotFound` | the payload as it is; its `errors` list holds each error's `__typename` and fields |
| A query for one record (a nullable entity) that found nothing; any other null result is a 200 with `null` | 404 | `{ "errors": [{ "__typename": "NotFound", "message": "…" }] }` |
| Bad input (parameters, body, graphql-js, a handler's `badInput`) | 400 | `{ "errors": [{ "message": "…" }] }` |
| No valid token | 401, `WWW-Authenticate: Bearer` | always `A valid bearer token is required.` (`UNAUTHENTICATED_MESSAGE`), so the body stays under 1 KiB whatever the token check says |
| The token check's bad input (a malformed `Tenant-Id`) / not allowed | 400 / 403 | its message |
| No `Tenant-Id`, and the token lists several tenants (or one left after a repeat in different case was dropped) and marks no default: `tenantNotNamed` | 400 | the token check's message. The token's tenants are never sent, and the surface never picks one itself, even when only one is listed |
| A role or scope not allowed | 403 | the runner's message |
| An unexpected failure, or the token check throwing | 500 | `Unexpected error.` and nothing else |
| A method the route doesn't answer | 405, with `Allow` | |
| An `Accept` that rules out `application/json` | 406 | |
| A body neither JSON nor form-encoded, or not UTF-8 by its charset, or compressed (any `Content-Encoding` but `identity`, or any `Transfer-Encoding` but `chunked` alone) | 415 | |
| A body over the limit | 413 | |
| An unknown path under `/api/` (with a valid token) | 404 | |

The statuses are the `rest` column of the runner's outcome table.

**Refusals before the body.** The token check runs first, before the route
is looked up, so a caller without a valid token gets the same 401 whatever
path, method or body it sends. Every refusal answered before the body is
read (the token check's, 404, 405, 406, 415, 413 by stated length, a GET with
a body, a POST with a query string) carries `Connection: close`, and the
socket is destroyed once the answer is written (`answerAndClose` from
[node-http-refusal](../node-http-refusal)), so nothing more is read. A client still sending its
body may see a reset instead of the answer. `100 Continue` is sent only to a
request that passed the token check and every header check. Requests
pipelined on one connection are taken in turn, never after a refusal. That
order (turn, checks, refusal or `100 Continue`, then the body) is
node-http-refusal's `admitRequest`, called with the surface's checks. A token check that throws is logged by jwt-tenant-auth's
`callerOrRefusal`. Failures inside an operation are logged by the runner's
`logFailure`, not by the surface.

**Body limit:** 1 MiB by default. Nothing decompresses a body: one with a
`Content-Encoding` other than `identity`, or a `Transfer-Encoding` other
than `chunked` alone (Node hands over `gzip, chunked` still compressed), is
refused (415) after the token check and before any of it is read, so the limit holds for all the surface
reads. A stated length over it is refused before
any is read; a chunked body is refused as soon as it crosses it; exactly the
limit is accepted. How long a body may take to arrive is the host's
`requestTimeout`.

## The OpenAPI document

Generated once at startup, OpenAPI 3.1. Each route's `GET` (queries) has a
query parameter per argument (`style: form` for lists, `deepObject` for input
objects); each `POST` takes the same arguments as a JSON or form body. The
argument schemas come from graphql-input-json-schema, with the framework
scalars' wire forms. The query parameters and the form body list only the
arguments the parameter parser takes (`takesParameters`: a scalar or enum, a
list of them, or an input object whose fields are all one of those). Any
other argument, such as a list of input objects or an input object holding
another, is left out of both, and the GET's description and the form schema's
say it can only be given in a JSON body (and, when it is required, that the
operation can only be called that way). Responses: 200 with the answer's schema (from the same
shape the surface sends), 404 and 409 where the operation can return them,
naming its declared errors, and the common refusals. A bearer security
scheme and an optional `Tenant-Id` header are declared. `info.version` is the
first 12 hex digits of the SHA-256 of the printed schema, so it changes
whenever the schema does.

## Choices the plan left open

- Paths are `/api/<operation>`, from the design notes' example.
- Unknown keys in a JSON body are refused, as unknown parameters are.
- A declared error's body is the payload itself, so a caller reads
  `errors[0].__typename` the same way on 404 and 409; every other error body
  is `{ errors: [{ message }] }`.
- Which types are entities (and so which fields are links) is decided by the
  runner's rule (`@spec(path: "entities.…")`). The answer is the runner's
  `result`, sent unchanged, and the OpenAPI document reads the same
  operation's `responseShape`.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The database tests start one embedded PostgreSQL 18 cluster per run
(`test/support/cluster.ts`, copied from service-surfaces-host), give each
file its own database, and stop the cluster with `pg_ctl` at the end. They
need Node 24 or later for `--test-global-setup`. The test service is
`test/fixtures` (folders and notes, with links, declared errors and every
argument type).

The siblings are installed as copies (`install-links=true`), so they share
one `graphql`. After rebuilding one, run `npm run refresh-siblings`; `npm
test` refuses to run against stale copies.

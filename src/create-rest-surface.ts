import type { IncomingMessage, ServerResponse } from 'node:http';
import { isNonNullType, type GraphQLField } from 'graphql';
import { OUTCOME_CODES, type CommandRunner, type Outcome } from 'graphql-command-runner';
import { callerOrRefusal, type Caller, type FailureLogger, type TokenCheck } from 'jwt-tenant-auth';
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  admitRequest,
  answerAndClose,
  answerMediaType,
  hasBody,
  headersOf,
  isBodySizeLimit,
  requestPath,
  utf8MediaType,
  type Refusal,
} from 'node-http-refusal';
import { openApiDocument, type DescribedOperation } from './openapi.ts';
import { ParameterError, variablesFromParameters } from './parameters.ts';

/** Every route starts with this: `/api/<operation>`. */
export const PATH_PREFIX = '/api/';
/** Where the OpenAPI document is served (GET, with a token like any route). */
export const OPENAPI_PATH = '/api/openapi.json';

/** The one message an unexpected failure is answered with: the runner's own for `internal`. */
export const INTERNAL_MESSAGE = 'Unexpected error.';

/** The message of every 401. */
export const UNAUTHENTICATED_MESSAGE = 'A valid bearer token is required.';

/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type Authenticate = TokenCheck['authenticate'];

/** Where the surface logs: `{ error, warn }`. One that throws is ignored. */
export type Logger = FailureLogger;

/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'service' | 'execute'>;

export interface RestSurfaceOptions {
  runner: Runner;
  authenticate: Authenticate;
  /** The OpenAPI document's title. Default: the service's name. */
  serviceName?: string;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface RestSurface {
  /** Every path the surface answers starts with this: `/api/`. */
  readonly pathPrefix: string;
  /** The request listener for every path under `pathPrefix`, for both `request` and `checkContinue`. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
  /** The OpenAPI 3.1 document, as plain data. */
  readonly openApi: Readonly<Record<string, unknown>>;
}

type Route = DescribedOperation;

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? {}),
  warn: (message, details) => console.warn(message, details ?? {}),
};

/** The logger, with whatever it throws ignored. */
function neverThrowing(logger: Logger): Logger {
  return {
    error(message, details) {
      try {
        logger.error(message, details);
      } catch {}
    },
    warn(message, details) {
      try {
        logger.warn(message, details);
      } catch {}
    },
  };
}

/** What is logged of a failure of the surface itself. */
function errorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };
  return { type: typeof error };
}

/** An outcome's HTTP status: the `rest` column of the runner's outcome table. */
function statusOf(outcome: Outcome): number {
  return OUTCOME_CODES[outcome].rest as number;
}


/**
 * The REST surface: one route per operation. Throws a TypeError naming every
 * problem with the options, and graphql-input-json-schema's errors for an
 * argument it can't describe (a recursive input type). A scalar the service
 * declares is described as any string.
 */
export function createRestSurface(options: RestSurfaceOptions): RestSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner?.service?.schema || !Array.isArray(runner.service.operations) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner, with its service and execute');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  if (options?.serviceName !== undefined && (typeof options.serviceName !== 'string' || options.serviceName === '')) {
    problems.push('serviceName must be a non-empty string when given');
  }
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(limit)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  if (problems.length) throw new TypeError(`The REST surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const { authenticate } = options;
  const logger = neverThrowing(options.logger ?? consoleLogger);
  const { service } = runner;
  const routes = new Map<string, Route>();
  for (const info of service.operations) {
    const root = info.kind === 'query' ? service.schema.getQueryType() : service.schema.getMutationType();
    const field = root?.getFields()[info.name] as GraphQLField<unknown, unknown> | undefined;
    if (!field) throw new TypeError(`The REST surface can't start: the schema has no ${info.kind} ${info.name}`);
    const path = PATH_PREFIX + info.name;
    // An operation that returns one nullable value, whose `ok` result can't hold null, answers null as not found.
    const nullIsNotFound = !isNonNullType(field.type) && !info.responseShape.nullable;
    routes.set(path, { info, field, path, nullIsNotFound });
  }
  const openApi = openApiDocument(service.schema, options.serviceName ?? service.name, service.description, [...routes.values()]);
  const openApiText = JSON.stringify(openApi);

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let caller!: Caller;
    let route: Route | undefined;
    let form = false;
    // Every check the headers allow, in order, the token check first: before the route is found or any body is
    // read. Then a POST's body, up to the limit; a GET takes none.
    const body = await admitRequest(req, res, {
      body: req.method === 'GET' ? 'none' : 'read',
      async check() {
        const checked = await checkToken(req);
        if ('status' in checked) return checked;
        caller = checked.caller;
        const path = requestPath(req.url);
        if (path === OPENAPI_PATH) {
          if (req.method !== 'GET') return refusal(req, 405, 'The OpenAPI document answers GET only.', { allow: 'GET' });
          if (!answerMediaType(req.headers.accept, ['application/json'])) return refusal(req, 406, 'The answer is application/json, which the Accept header rules out.');
          if (hasBody(req)) return refusal(req, 400, 'A GET takes no body.');
          return undefined;
        }
        route = path === null ? undefined : routes.get(path);
        if (!route) return refusal(req, 404, 'No route has that path.');
        const allowed = route.info.kind === 'query' ? ['GET', 'POST'] : ['POST'];
        if (!allowed.includes(req.method ?? '')) return refusal(req, 405, `${route.info.name} answers ${allowed.join(' and ')} only.`, { allow: allowed.join(', ') });
        if (!answerMediaType(req.headers.accept, ['application/json'])) return refusal(req, 406, 'The answer is application/json, which the Accept header rules out.');
        if (req.method === 'GET') return hasBody(req) ? refusal(req, 400, 'A GET takes no body; send its arguments in the query string.') : undefined;
        if (queryOf(req.url) !== '') return refusal(req, 400, "A POST's arguments go in its body, not the query string.");
        if (hasBody(req)) {
          // Nothing here decompresses a body, so a compressed one is refused rather than taken as it is: the body
          // limit then holds for everything the surface reads.
          if (!isIdentityEncoding(req.headers['content-encoding'])) return refusal(req, 415, 'Send the body uncompressed: no Content-Encoding.');
          // Node takes `Transfer-Encoding: gzip, chunked` and hands over the body still compressed.
          if (!isChunkedOnly(req.headers['transfer-encoding'])) return refusal(req, 415, 'Send the body uncompressed: no Transfer-Encoding but chunked.');
          const type = utf8MediaType(req.headers['content-type']);
          if (type === 'application/x-www-form-urlencoded') form = true;
          else if (type !== 'application/json') return refusal(req, 415, 'Send the arguments as application/json or application/x-www-form-urlencoded, in UTF-8.');
        }
        return undefined;
      },
      maxBodySize: limit,
      tooLarge: () => refusal(req, 413, 'The request body is too large.'),
      // The generic answer a failure outside an operation gets.
      failure: { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ errors: [{ message: INTERNAL_MESSAGE }] }) },
    }).catch((error: unknown) => {
      // admitRequest has answered with `failure` and closed: only the log is left.
      logger.error('the REST surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
      return undefined;
    });
    if (body === undefined) return;
    if (!route) return send(req, res, 200, openApiText);

    let variables: Record<string, unknown>;
    try {
      if (body === true) variables = variablesFromParameters(route.field.args, queryOf(req.url));
      else {
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(body);
        } catch {
          return refuse(req, res, refusal(req, 400, 'The request body is not UTF-8.'));
        }
        if (text === '') variables = Object.create(null);
        else variables = form ? variablesFromParameters(route.field.args, text) : variablesFromJson(route.field, text);
      }
    } catch (error) {
      if (error instanceof ParameterError) return send(req, res, 400, JSON.stringify({ errors: [{ message: error.message }] }));
      throw error;
    }

    const result = await runner.execute({ document: route.info.responseDocument, variables, operationName: route.info.name, caller });
    switch (result.outcome) {
      case 'ok':
        // The result is sent unchanged: every field in wire form, each link as a bare ID.
        return send(req, res, 200, JSON.stringify(result.result));
      case 'notFound':
      case 'declaredError':
        // The payload as it is, its declared errors by type name; for a null entity, the runner's NotFound alone.
        return send(req, res, statusOf(result.outcome), JSON.stringify(result.result !== null ? result.result : { errors: result.errors }));
      case 'badInput':
      case 'notAllowed':
      case 'missingScope':
        return send(req, res, statusOf(result.outcome), JSON.stringify({ errors: [{ message: result.message }] }));
      default:
        return send(req, res, 500, JSON.stringify({ errors: [{ message: INTERNAL_MESSAGE }] }));
    }
  }

  /** The caller, or the refusal the token check calls for. */
  async function checkToken(req: IncomingMessage): Promise<{ caller: Caller } | Refusal> {
    const result = await callerOrRefusal(() => authenticate(headersOf(req)), logger, { method: req.method, path: requestPath(req.url) });
    if (result.ok) return { caller: result.caller };
    switch (result.outcome) {
      case 'internal':
        return refusal(req, 500, INTERNAL_MESSAGE);
      case 'unauthenticated':
        // A fixed sentence, so the refusal of a request without a valid token stays well under 1 KiB whatever
        // the token check's own message says.
        return refusal(req, statusOf('unauthenticated'), UNAUTHENTICATED_MESSAGE, { 'www-authenticate': 'Bearer' });
      case 'tenantNotNamed':
        // Bad input on this surface: a REST request can name its tenant only in the header. The token's
        // tenants are never sent, and none is picked for the caller, even when only one is listed.
        return refusal(req, statusOf('badInput'), result.message);
      default:
        return refusal(req, statusOf(result.outcome), result.message);
    }
  }

  return {
    pathPrefix: PATH_PREFIX,
    openApi,
    async handle(req, res) {
      try {
        await serve(req, res);
      } catch (error) {
        logger.error('the REST surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
        if (res.headersSent || res.writableEnded) res.destroy();
        else refuse(req, res, refusal(req, 500, INTERNAL_MESSAGE));
      }
    },
  };
}

/** A JSON body's arguments: an object, taken as it is (explicit nulls included), naming only arguments the operation takes. */
function variablesFromJson(field: GraphQLField<unknown, unknown>, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ParameterError('The request body is not valid JSON.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ParameterError('The request body must be a JSON object of arguments.');
  const names = new Set(field.args.map((arg) => arg.name));
  for (const key of Object.keys(value)) {
    if (!names.has(key)) throw new ParameterError(`${JSON.stringify(key.slice(0, 64))} is not an argument this operation takes.`);
  }
  return value as Record<string, unknown>;
}

/** No Content-Encoding, or only `identity`. */
function isIdentityEncoding(header: string | undefined): boolean {
  if (header === undefined) return true;
  return header.split(',').every((coding) => coding.trim().toLowerCase() === 'identity' || coding.trim() === '');
}

/** No Transfer-Encoding, or `chunked` alone. */
function isChunkedOnly(header: string | undefined): boolean {
  return header === undefined || header.trim().toLowerCase() === 'chunked';
}

function queryOf(target: string | undefined): string {
  const query = target?.indexOf('?') ?? -1;
  return query === -1 ? '' : target!.slice(query + 1);
}

/** A JSON answer's headers. A GET's answer may be kept only by the caller's own cache. */
function jsonHeaders(req: IncomingMessage): Record<string, string> {
  return { 'content-type': 'application/json; charset=utf-8', ...(req.method === 'GET' ? { 'cache-control': 'private' } : {}) };
}

/** Writes a JSON answer. */
function send(req: IncomingMessage, res: ServerResponse, status: number, body: string): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...jsonHeaders(req), 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/** The answer that refuses a request: after it the connection is closed, so nothing more of the request is read. */
function refusal(req: IncomingMessage, status: number, message: string, headers: Record<string, string> = {}): Refusal {
  return { status, headers: { ...jsonHeaders(req), ...headers }, body: JSON.stringify({ errors: [{ message }] }) };
}

/** Answers with a refusal outside `admitRequest`: once the body has been read, or after a failure. */
function refuse(req: IncomingMessage, res: ServerResponse, { status, headers, body }: Refusal): void {
  answerAndClose(req, res, status, headers, body);
}


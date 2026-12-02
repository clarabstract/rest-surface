import type { IncomingMessage, ServerResponse } from 'node:http';
import { parse, type DocumentNode, type GraphQLField } from 'graphql';
import {
  MASKED_MESSAGE,
  NOT_FOUND_MESSAGE,
  NOT_FOUND_TYPENAME,
  consoleLogger,
  errorDetails,
  outcomeCode,
  outcomeOf,
  responseShape,
  withLinksAsIds,
  type CommandRunner,
  type Logger,
} from 'graphql-command-runner';
import { logAuthenticateFailure, type Authenticate, type AuthenticateResult, type Caller } from 'jwt-tenant-auth';
import {
  TOO_LARGE,
  acceptsJson,
  answerAndClose,
  hasBody,
  headersOf,
  readBody,
  requestPath,
  sendContinueIfAsked,
  takeRequestInTurn,
  utf8MediaType,
} from 'node-http-refusal';
import { openApiDocument, type DescribedOperation } from './openapi.ts';
import { ParameterError, variablesFromParameters } from './parameters.ts';

/** Every route starts with this: `/api/<operation>`. */
export const PATH_PREFIX = '/api/';
/** Where the OpenAPI document is served (GET, with a token like any route). */
export const OPENAPI_PATH = '/api/openapi.json';
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

/** The token check's `authenticate`, from jwt-tenant-auth. The surface verifies no tokens itself. */
export type { Authenticate };

/** What the surface needs of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;

export interface RestSurfaceOptions {
  runner: Runner;
  authenticate: Authenticate;
  /** The OpenAPI document's title. */
  serviceName: string;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface RestSurface {
  /** Every path the surface answers: one per operation, and the OpenAPI document's. */
  readonly paths: readonly string[];
  /** The request listener for any of `paths`, for both `request` and `checkContinue`. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
  /** The OpenAPI 3.1 document, as plain data. */
  readonly openApi: Readonly<Record<string, unknown>>;
}

interface Route extends DescribedOperation {
  document: DocumentNode;
}

const REFUSED = new Set(['unauthenticated', 'badInput', 'notAllowed']);

/**
 * The REST surface: one route per operation. Throws a TypeError naming every
 * problem with the options, and graphql-input-json-schema's errors for an
 * argument it can't describe (a custom scalar other than the framework's, a
 * recursive input type).
 */
export function createRestSurface(options: RestSurfaceOptions): RestSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner?.schema || !Array.isArray(runner.operations) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner with a schema, operations and execute');
  }
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  if (typeof options?.serviceName !== 'string' || options.serviceName === '') problems.push('serviceName must be a non-empty string');
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  if (problems.length) throw new TypeError(`The REST surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const { authenticate } = options;
  const logger = options.logger ?? consoleLogger;
  const routes = new Map<string, Route>();
  for (const info of runner.operations) {
    const root = info.kind === 'query' ? runner.schema.getQueryType() : runner.schema.getMutationType();
    const field = root?.getFields()[info.name] as GraphQLField<unknown, unknown> | undefined;
    if (!field) throw new TypeError(`The REST surface can't start: the schema has no ${info.kind} ${info.name}`);
    const path = PATH_PREFIX + info.name;
    routes.set(path, { info, field, path, shape: responseShape(runner.schema, info.responseDocument), document: parse(info.responseDocument) });
  }
  const openApi = openApiDocument(runner.schema, options.serviceName, [...routes.values()]);
  const openApiText = JSON.stringify(openApi);

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The token check comes first: before the route is found or any body is read.
    const caller = await checkToken(req, res);
    if (!caller) return;
    const path = requestPath(req.url);
    if (path === OPENAPI_PATH) {
      if (req.method !== 'GET') return refuse(req, res, 405, 'The OpenAPI document answers GET only.', { allow: 'GET' });
      if (hasBody(req)) return refuse(req, res, 400, 'A GET takes no body.');
      return send(req, res, 200, openApiText);
    }
    const route = path === null ? undefined : routes.get(path);
    if (!route) return refuse(req, res, 404, 'No route has that path.');

    const allowed = route.info.kind === 'query' ? ['GET', 'POST'] : ['POST'];
    if (!allowed.includes(req.method ?? '')) {
      return refuse(req, res, 405, `${route.info.name} answers ${allowed.join(' and ')} only.`, { allow: allowed.join(', ') });
    }
    if (!acceptsJson(req.headers.accept)) return refuse(req, res, 406, 'The answer is application/json, which the Accept header rules out.');

    let variables: Record<string, unknown>;
    if (req.method === 'GET') {
      if (hasBody(req)) return refuse(req, res, 400, 'A GET takes no body; send its arguments in the query string.');
      try {
        variables = variablesFromParameters(route.field.args, queryOf(req.url));
      } catch (error) {
        if (error instanceof ParameterError) return send(req, res, 400, JSON.stringify({ errors: [{ message: error.message }] }));
        throw error;
      }
    } else {
      const read = await readArguments(req, res, route);
      if (!read) return;
      variables = read;
    }

    const result = await runner.execute({ document: route.document, variables, operationName: route.info.name, caller });
    const outcome = outcomeOf(result, route.info);
    const payload = result.data?.[route.info.name];
    if (outcome === undefined) return send(req, res, 200, JSON.stringify(withLinksAsIds(route.shape, payload)));
    const status = outcomeCode(outcome, 'rest') as number;
    if (result.errors?.length) return send(req, res, status, JSON.stringify({ errors: result.errors.map((e) => ({ message: e.message })) }));
    if (outcome === 'notFound' && payload === null) {
      return send(req, res, status, JSON.stringify({ errors: [{ __typename: NOT_FOUND_TYPENAME, message: NOT_FOUND_MESSAGE }] }));
    }
    if (outcome === 'notFound' || outcome === 'declaredError') return send(req, res, status, JSON.stringify(withLinksAsIds(route.shape, payload)));
    return send(req, res, 500, JSON.stringify({ errors: [{ message: MASKED_MESSAGE }] }));
  }

  /** The caller, or undefined once a refusal has been answered. */
  async function checkToken(req: IncomingMessage, res: ServerResponse): Promise<Caller | undefined> {
    let result: AuthenticateResult;
    try {
      result = await authenticate(headersOf(req));
    } catch (error) {
      logAuthenticateFailure(logger, error, { method: req.method, path: requestPath(req.url) });
      refuse(req, res, 500, MASKED_MESSAGE);
      return undefined;
    }
    if (result?.ok === true && result.caller !== null && typeof result.caller === 'object') return result.caller;
    if (result?.ok === false && REFUSED.has(result.outcome) && typeof result.message === 'string') {
      const status = outcomeCode(result.outcome, 'rest') as number;
      refuse(req, res, status, result.message, status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      return undefined;
    }
    logger.error('authenticate returned something that is neither a caller nor a refusal');
    refuse(req, res, 500, MASKED_MESSAGE);
    return undefined;
  }

  /** A POST's arguments, from its body; undefined once a refusal has been answered. */
  async function readArguments(req: IncomingMessage, res: ServerResponse, route: Route): Promise<Record<string, unknown> | undefined> {
    if (queryOf(req.url) !== '') {
      refuse(req, res, 400, "A POST's arguments go in its body, not the query string.");
      return undefined;
    }
    let form = false;
    if (hasBody(req)) {
      const type = utf8MediaType(req.headers['content-type']);
      if (type === 'application/x-www-form-urlencoded') form = true;
      else if (type !== 'application/json') {
        refuse(req, res, 415, 'Send the arguments as application/json or application/x-www-form-urlencoded, in UTF-8.');
        return undefined;
      }
      if (Number(req.headers['content-length']) > limit) {
        refuse(req, res, 413, 'The request body is too large.');
        return undefined;
      }
    }
    // Every check the headers allow has passed, the token check first.
    sendContinueIfAsked(req, res);
    let body: Buffer | typeof TOO_LARGE;
    try {
      body = await readBody(req, limit);
    } catch {
      // The client went away mid-body: nobody to answer.
      res.destroy();
      return undefined;
    }
    if (body === TOO_LARGE) {
      refuse(req, res, 413, 'The request body is too large.');
      return undefined;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      refuse(req, res, 400, 'The request body is not UTF-8.');
      return undefined;
    }
    try {
      if (text === '') return Object.create(null);
      if (form) return variablesFromParameters(route.field.args, text);
      return variablesFromJson(route.field, text);
    } catch (error) {
      if (!(error instanceof ParameterError)) throw error;
      send(req, res, 400, JSON.stringify({ errors: [{ message: error.message }] }));
      return undefined;
    }
  }

  return {
    paths: [...routes.keys(), OPENAPI_PATH],
    openApi,
    handle(req, res) {
      return takeRequestInTurn(req, res, async () => {
        try {
          await serve(req, res);
        } catch (error) {
          logger.error('the REST surface failed', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
          if (res.headersSent || res.writableEnded) res.destroy();
          else refuse(req, res, 500, MASKED_MESSAGE);
        }
      });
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

/**
 * Refuses a request whose body hasn't been read: answers, then destroys the
 * connection once the answer is written, so nothing more of it is read.
 */
function refuse(req: IncomingMessage, res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  answerAndClose(req, res, status, { ...jsonHeaders(req), ...headers }, JSON.stringify({ errors: [{ message }] }));
}


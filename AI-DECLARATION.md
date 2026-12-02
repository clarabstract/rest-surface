---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes (`framework/how-it-works/surfaces.md`, "REST") and solution plan; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests for the parameter parser (each type's conversion, empty and missing parameters, lists, one-level input objects, unknown and malformed keys, prototype keys, the pair limit) and the Accept check. Tests over HTTP and raw sockets against the real `graphql-command-runner` on an embedded PostgreSQL 18 cover routes and methods, 405/406/415, caller-only caching of GET answers, query-string, form and JSON bodies, wire forms, each outcome's status and body (200, 400, 401, 403, 404, 409, 500), links as bare IDs, tenant isolation, idempotency keys, the token check before any body arrives (no `100 Continue`, connection closed), 413 by stated length and while streaming, and the OpenAPI document, with answers validated against its schemas by Ajv. One file uses jwt-tenant-auth's real token check against its local issuer.
- What doesn't: no human code review, no security audit, no fuzzing of the parameter parser, no load or flood test, no HTTP/2 or TLS, no OpenAPI linter or client (Restish) run against the document, and no test through service-surfaces-host.

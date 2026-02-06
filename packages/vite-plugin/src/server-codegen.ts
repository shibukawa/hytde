import { parseHTML } from "linkedom";
import { parseDocument } from "@hytde/parser";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { readFile, writeFile, mkdir, stat, readdir } from "node:fs/promises";
import { statSync } from "node:fs";

export type RouteGroupRule = {
  match: string;
  path: string;
  logicPath?: string;
};

export type GenServerOptions = {
  enabled?: boolean;
  entryFile?: string;
  extraEndpoints?: string[];
  routeGroups?: RouteGroupRule[];
};

type RouteKind = "fetch" | "stream" | "sse" | "polling";

type RouteResponse = {
  status: number;
  schema?: JsonSchema;
  sample?: unknown;
  hasBody: boolean;
};

type RouteEntry = {
  method: string;
  path: string;
  kind: RouteKind;
  params: string[];
  requestSchema?: JsonSchema;
  requestContentType?: string;
  responses: RouteResponse[];
};

type JsonSchema = Record<string, unknown>;

type MswRouteCandidate = {
  method: string;
  path: string;
};

type RouteGroupAssignment = {
  rule: RouteGroupRule;
  routes: RouteEntry[];
};

type RouteGroupOutput = {
  path: string;
  logicPath: string;
  routes: RouteEntry[];
  baseName: string;
};

const DEFAULT_ENTRY_FILE = "server.ts";
const DEFAULT_API_FILE = "api.ts";
const DEFAULT_OPENAPI_FILE = "openapi.json";
const JSON_MIME = "application/json";
const SSE_MIME = "text/event-stream";
const STREAM_MIME = "application/x-ndjson";

export async function runGenServer(
  options: GenServerOptions,
  rootDir: string,
  htmlEntries: string[],
  inputPaths?: string[]
): Promise<void> {
  if (!options.enabled) {
    return;
  }
  const entryFile = options.entryFile?.trim() || DEFAULT_ENTRY_FILE;
  const entryPath = resolve(rootDir, entryFile);
  const openapiPath = resolve(dirname(entryPath), DEFAULT_OPENAPI_FILE);

  const routeMap = new Map<string, RouteEntry>();
  await collectRoutesFromHtml(routeMap, htmlEntries, rootDir);
  await collectRoutesFromMsw(routeMap, rootDir, inputPaths);
  for (const entry of routeMap.values()) {
    if (entry.responses.length === 0) {
      entry.responses.push({ status: 200, hasBody: true });
    }
  }
  const mergedRoutes = Array.from(routeMap.values());

  const openapi = await buildOpenApiSpec(mergedRoutes);
  const mergedOpenapi = await mergeExtraOpenApi(openapi, options.extraEndpoints, rootDir);
  await writeFileSafely(openapiPath, JSON.stringify(mergedOpenapi, null, 2));

  const groupOutputs = resolveRouteGroupOutputs(options.routeGroups, rootDir, entryPath, mergedRoutes);
  await generateRouteFiles(groupOutputs);
  await generateEntryFile(entryPath, groupOutputs);
}

async function collectRoutesFromHtml(routeMap: Map<string, RouteEntry>, htmlEntries: string[], rootDir: string): Promise<void> {
  for (const htmlPath of htmlEntries) {
    const html = await readFile(htmlPath, "utf8").catch(() => null);
    if (!html) {
      continue;
    }
    const doc = parseHtmlDocument(html);
    const parsed = parseDocument(doc);
    for (const target of parsed.requestTargets ?? []) {
      const resolved = resolveUrlTemplate(target.urlTemplate, htmlPath, rootDir);
      if (!resolved) {
        continue;
      }
      const entry = ensureRouteEntry(routeMap, {
        method: target.method,
        path: resolved.path,
        kind: target.kind,
        params: resolved.params,
        responses: []
      });
      entry.kind = mergeRouteKind(entry.kind, target.kind);
      mergeRouteParams(entry, resolved.params);
      if (target.form && target.method !== "GET" && target.method !== "HEAD") {
        const formResult = buildFormRequestSchema(target.form);
        if (formResult && formResult.schema && !entry.requestSchema) {
          entry.requestSchema = formResult.schema;
          entry.requestContentType = formResult.contentType;
        }
      }
    }

    for (const rule of parsed.mockRules ?? []) {
      const normalized = normalizeMockPattern(rule.rawPattern || "");
      if (!normalized.path) {
        continue;
      }
      const path = ensureLeadingSlash(normalized.path);
      const method = rule.method || "GET";
      const entry = ensureRouteEntry(routeMap, {
        method,
        path,
        kind: "fetch",
        params: normalized.params,
        responses: []
      });
      mergeRouteParams(entry, normalized.params);
      const status = rule.status ?? 200;
      const mockFile = resolveFixturePath(rule.path, htmlPath, rootDir);
      const mockPayload = mockFile ? await readJsonSafe(mockFile) : null;
      const { schema, sample, hasBody } = await resolveResponseSchema(mockPayload);
      upsertResponse(entry.responses, {
        status,
        schema,
        sample,
        hasBody
      });
    }
  }
}

async function collectRoutesFromMsw(
  routeMap: Map<string, RouteEntry>,
  rootDir: string,
  inputPaths?: string[]
): Promise<void> {
  const scriptEntries = await collectScriptEntries(rootDir, inputPaths);
  const candidates: MswRouteCandidate[] = [];
  for (const scriptPath of scriptEntries) {
    const content = await readFile(scriptPath, "utf8").catch(() => null);
    if (!content) {
      continue;
    }
    if (!content.includes("setupWorker") && !content.includes("setupServer") && !content.includes("msw")) {
      continue;
    }
    candidates.push(...parseMswRoutes(content));
  }
  for (const candidate of candidates) {
    const path = normalizePathParams(candidate.path);
    const entry = ensureRouteEntry(routeMap, {
      method: candidate.method,
      path,
      kind: "fetch",
      params: extractPathParams(path),
      responses: []
    });
    if (entry.responses.length === 0) {
      entry.responses.push({ status: 200, hasBody: false });
    }
  }
}

async function buildOpenApiSpec(routes: RouteEntry[]): Promise<Record<string, unknown>> {
  const paths: Record<string, unknown> = {};
  for (const route of routes) {
    const entry = (paths[route.path] ?? {}) as Record<string, unknown>;
    const responses: Record<string, unknown> = {};
    for (const response of route.responses.length > 0 ? route.responses : [{ status: 200, hasBody: false }]) {
      if (!response.hasBody) {
        responses[String(response.status)] = { description: describeStatus(response.status) };
        continue;
      }
      const contentType = resolveResponseContentType(route.kind);
      const content: Record<string, unknown> = {
        schema: response.schema ?? { type: "object" }
      };
      if (!response.schema && response.sample !== undefined) {
        content.example = response.sample;
      }
      responses[String(response.status)] = {
        description: describeStatus(response.status),
        content: {
          [contentType]: content
        }
      };
    }
    const parameters = route.params.map((param) => ({
      name: param,
      in: "path",
      required: true,
      schema: { type: "string" }
    }));
    const operation: Record<string, unknown> = {
      responses,
      ...(parameters.length > 0 ? { parameters } : {})
    };
    if (route.requestSchema && route.method !== "GET" && route.method !== "HEAD") {
      const requestContentType = route.requestContentType ?? JSON_MIME;
      operation.requestBody = {
        content: {
          [requestContentType]: {
            schema: route.requestSchema
          }
        }
      };
    }
    entry[route.method.toLowerCase()] = operation;
    paths[route.path] = entry;
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "HyTDE API",
      version: "0.1.0"
    },
    paths
  };
}

async function mergeExtraOpenApi(
  base: Record<string, unknown>,
  extraEndpoints: string[] | undefined,
  rootDir: string
): Promise<Record<string, unknown>> {
  if (!extraEndpoints || extraEndpoints.length === 0) {
    return base;
  }
  const merged = structuredClone(base);
  for (const entry of extraEndpoints) {
    const candidate = resolve(rootDir, entry);
    const payload = await readJsonSafe(candidate);
    if (!payload || typeof payload !== "object") {
      continue;
    }
    const extra = payload as Record<string, unknown>;
    if (extra.paths && typeof extra.paths === "object") {
      merged.paths = {
        ...(merged.paths as Record<string, unknown>),
        ...(extra.paths as Record<string, unknown>)
      };
    }
    if (extra.components && typeof extra.components === "object") {
      merged.components = {
        ...(merged.components as Record<string, unknown>),
        ...(extra.components as Record<string, unknown>)
      };
    }
    for (const key of ["tags", "servers", "security"]) {
      if (extra[key] && !merged[key]) {
        merged[key] = extra[key];
      }
    }
  }
  return merged;
}

async function generateRouteFiles(groups: RouteGroupOutput[]): Promise<void> {
  for (const group of groups) {
    await mkdir(dirname(group.path), { recursive: true });
    const routeSource = buildRouteFileSource(group);
    await writeFile(group.path, routeSource);
    if (!(await exists(group.logicPath))) {
      await mkdir(dirname(group.logicPath), { recursive: true });
      const logicSource = buildLogicFileSource(group);
      await writeFile(group.logicPath, logicSource);
    }
  }
}

async function generateEntryFile(entryPath: string, groups: RouteGroupOutput[]): Promise<void> {
  if (await exists(entryPath)) {
    return;
  }
  await mkdir(dirname(entryPath), { recursive: true });
  const entrySource = buildEntryFileSource(entryPath, groups);
  await writeFile(entryPath, entrySource);
}

function resolveRouteGroupOutputs(
  rules: RouteGroupRule[] | undefined,
  rootDir: string,
  entryPath: string,
  routes: RouteEntry[]
): RouteGroupOutput[] {
  const effectiveRules = rules && rules.length > 0 ? rules : [{ match: "/", path: DEFAULT_API_FILE }];
  const assignments = assignRoutesToGroups(effectiveRules, routes);
  const outputs: RouteGroupOutput[] = [];
  for (const assignment of assignments) {
    const absolutePath = resolve(rootDir, assignment.rule.path);
    const logicPath = resolve(
      rootDir,
      assignment.rule.logicPath ?? defaultLogicPath(assignment.rule.path)
    );
    outputs.push({
      path: absolutePath,
      logicPath,
      routes: assignment.routes,
      baseName: fileBaseName(assignment.rule.path)
    });
  }
  if (outputs.length === 0 && routes.length > 0) {
    const defaultPath = resolve(rootDir, DEFAULT_API_FILE);
    outputs.push({
      path: defaultPath,
      logicPath: resolve(rootDir, defaultLogicPath(DEFAULT_API_FILE)),
      routes,
      baseName: fileBaseName(DEFAULT_API_FILE)
    });
  }
  return outputs;
}

function assignRoutesToGroups(rules: RouteGroupRule[], routes: RouteEntry[]): RouteGroupAssignment[] {
  const assignments: RouteGroupAssignment[] = rules.map((rule) => ({ rule, routes: [] }));
  for (const route of routes) {
    const matched: RouteGroupAssignment[] = [];
    for (const assignment of assignments) {
      if (matchesRule(route.path, assignment.rule.match)) {
        matched.push(assignment);
      }
    }
    if (matched.length === 0) {
      continue;
    }
    if (matched.length > 1) {
      console.warn("[hytde] routeGroups matched multiple rules; using first", {
        path: route.path,
        matches: matched.map((entry) => entry.rule.match)
      });
    }
    matched[0].routes.push(route);
  }
  return assignments.filter((assignment) => assignment.routes.length > 0);
}

function matchesRule(path: string, rule: string): boolean {
  if (rule.startsWith("/^") && rule.endsWith("/")) {
    try {
      const pattern = rule.slice(1, -1);
      const regex = new RegExp(pattern);
      return regex.test(path);
    } catch {
      return false;
    }
  }
  if (rule.startsWith("/")) {
    return path.startsWith(rule);
  }
  return path.includes(rule);
}

function buildRouteFileSource(group: RouteGroupOutput): string {
  const handlerType = `${toPascalCase(group.baseName)}HandlerImplementation`;
  const registerName = `register${toPascalCase(group.baseName)}Routes`;
  const schemas: string[] = [];
  const responseTypes: string[] = [];
  const handlerSignatures: string[] = [];
  const routes: string[] = [];

  for (const route of group.routes) {
    const baseId = routeIdentifier(route.method, route.path);
    const paramsSchemaName = `${baseId}ParamsSchema`;
    if (route.params.length > 0) {
      const shape = formatObjectLiteral(route.params.map((param) => `${param}: z.string()`), "  ");
      schemas.push(`const ${paramsSchemaName} = z.object(${shape});`);
    }
    const responseSchemaNames: Array<{ status: number; name: string; schema?: JsonSchema }> = [];
    let bodySchemaName: string | null = null;
    if (route.requestSchema) {
      bodySchemaName = `${baseId}BodySchema`;
      schemas.push(`const ${bodySchemaName} = ${jsonSchemaToZod(route.requestSchema)};`);
    }
    for (const response of route.responses) {
      if (!response.hasBody) {
        continue;
      }
      const schemaName = `${baseId}Response${response.status}Schema`;
      responseSchemaNames.push({ status: response.status, name: schemaName, schema: response.schema });
      schemas.push(`const ${schemaName} = ${jsonSchemaToZod(response.schema)};`);
    }

    const responseTypeName = `${baseId}Response`;
    responseTypes.push(buildResponseType(responseTypeName, responseSchemaNames, route.responses));
    const handlerKey = `${route.method} ${route.path}`;
    const handlerReturn = resolveHandlerReturnType(route, responseTypeName, responseSchemaNames);
    const handlerArgs = resolveHandlerArgs(route, route.params.length > 0 ? paramsSchemaName : null, bodySchemaName);
    handlerSignatures.push(`  "${handlerKey}": (${handlerArgs}) => ${handlerReturn};`);

    const defaultStatus = resolveDefaultStatus(route.responses);
    const handlerAccess = `handlers["${handlerKey}"]`;
    const routeHandler = buildRouteHandler({
      route,
      handlerAccess,
      paramsSchemaName: route.params.length > 0 ? paramsSchemaName : null,
      bodySchemaName,
      responseSchemas: responseSchemaNames,
      responseTypeName,
      defaultStatus
    });
    routes.push(routeHandler);
  }

  const helpers = buildRouteHelpers();
  return [
    `// Code generated by HyTDE server codegen. DO NOT EDIT.`,
    ``,
    `import type { Context, Hono } from "hono";`,
    `import type { ContentfulStatusCode, StatusCode } from "hono/utils/http-status";`,
    `import { z } from "zod";`,
    ``,
    schemas.join("\n\n"),
    ``,
    responseTypes.join("\n\n"),
    `export type ${handlerType} = {`,
    handlerSignatures.join("\n"),
    `};`,
    ``,
    `export function ${registerName}(app: Hono, handlers: ${handlerType}): void {`,
    routes.join("\n\n"),
    `}`,
    ``,
    helpers
  ]
    .join("\n");
}

function buildLogicFileSource(group: RouteGroupOutput): string {
  const handlerType = `${toPascalCase(group.baseName)}HandlerImplementation`;
  const handlerVar = `${toCamelCase(group.baseName)}Handlers`;
  const routeImport = toRelativeImportJs(group.logicPath, group.path);
  const stubEntries = group.routes.map((route) => buildLogicStub(route));
  return [
    `import type { ${handlerType} } from "${routeImport}";`,
    ``,
    `export const ${handlerVar}: ${handlerType} = {`,
    stubEntries.join("\n"),
    `};`
  ].join("\n");
}

function buildEntryFileSource(entryPath: string, groups: RouteGroupOutput[]): string {
  const imports: string[] = [];
  const registrations: string[] = [];
  for (const group of groups) {
    const registerName = `register${toPascalCase(group.baseName)}Routes`;
    const handlerVar = `${toCamelCase(group.baseName)}Handlers`;
    const importPath = toRelativeImportJs(entryPath, group.path);
    const logicImport = toRelativeImportJs(entryPath, group.logicPath);
    imports.push(`import { ${registerName} } from "${importPath}";`);
    imports.push(`import { ${handlerVar} } from "${logicImport}";`);
    registrations.push(`  ${registerName}(app, ${handlerVar});`);
  }
  return [
    `import { Hono } from "hono";`,
    ...imports,
    ``,
    `export const app = new Hono();`,
    ...registrations,
    ``,
    `export default app;`
  ].join("\n");
}

function buildRouteHandler(options: {
  route: RouteEntry;
  handlerAccess: string;
  paramsSchemaName: string | null;
  bodySchemaName: string | null;
  responseSchemas: Array<{ status: number; name: string; schema?: JsonSchema }>;
  responseTypeName: string;
  defaultStatus: number;
}): string {
  const { route, handlerAccess, paramsSchemaName, bodySchemaName, responseSchemas, responseTypeName, defaultStatus } =
    options;
  const method = route.method.toLowerCase();
  const honoPath = route.path.replace(/\{([^}]+)\}/g, ":$1");
  const args: string[] = [];
  if (paramsSchemaName) {
    args.push(`params: ${paramsSchemaName}.parse(c.req.param())`);
  }
  args.push(`query: c.req.query()`);
  if (method !== "get" && method !== "head") {
    const bodyReader =
      route.requestContentType === "multipart/form-data" ? "readFormBody(c)" : "readJsonBody(c)";
    const bodyExpr = bodySchemaName ? `${bodySchemaName}.parse(await ${bodyReader})` : `await ${bodyReader}`;
    args.push(`body: ${bodyExpr}`);
  }
  const handlerArgs = formatObjectLiteral(args, "      ", "    ");
  if (route.kind === "sse" || route.kind === "stream") {
    return [
      `  app.${method}("${honoPath}", async (c: Context) => {`,
      `    const result = await ${handlerAccess}(${handlerArgs});`,
      `    return createStreamResponse(result, "${resolveResponseContentType(route.kind)}");`,
      `  });`
    ].join("\n");
  }

  const responseCases = responseSchemas
    .map((schema) =>
      [
        `      if (status === ${schema.status}) {`,
        `        return ${schema.name}.parse(body);`,
        `      }`
      ].join("\n")
    )
    .join("\n");
  const responseParser =
    responseSchemas.length > 0
      ? [
          `    const parsedBody = (() => {`,
          responseCases,
          `      return body;`,
          `    })();`
        ].join("\n")
      : `    const parsedBody = body;`;
  return [
    `  app.${method}("${honoPath}", async (c: Context) => {`,
    `    const result = await ${handlerAccess}(${handlerArgs});`,
    `    const normalized = normalizeResponse(result, ${defaultStatus});`,
    `    const status = normalized.status;`,
    `    const body = normalized.body;`,
    `    if (body === undefined) {`,
    `      return c.body(null, status as StatusCode);`,
    `    }`,
    responseParser,
    `    return c.json(parsedBody, status as ContentfulStatusCode);`,
    `  });`
  ].join("\n");
}

function buildResponseType(
  typeName: string,
  responseSchemas: Array<{ status: number; name: string; schema?: JsonSchema }>,
  responses: RouteResponse[]
): string {
  if (responses.length <= 1) {
    const only = responses[0];
    if (!only || !only.hasBody) {
      return `export type ${typeName} = void;`;
    }
    const schemaName = responseSchemas.find((schema) => schema.status === only.status)?.name;
    const schemaType = schemaName ? `z.infer<typeof ${schemaName}>` : "unknown";
    return `export type ${typeName} = ${schemaType};`;
  }
  const entries = responses.map((response) => {
    if (!response.hasBody) {
      return `{ status: ${response.status} }`;
    }
    const schemaName = responseSchemas.find((schema) => schema.status === response.status)?.name;
    const schemaType = schemaName ? `z.infer<typeof ${schemaName}>` : "unknown";
    return `{ status: ${response.status}; body: ${schemaType} }`;
  });
  return `export type ${typeName} = ${entries.join(" | ")};`;
}

function resolveHandlerReturnType(
  route: RouteEntry,
  responseTypeName: string,
  responseSchemas: Array<{ status: number; name: string; schema?: JsonSchema }>
): string {
  if (route.kind === "sse" || route.kind === "stream") {
    const streamItemType = responseSchemas[0]?.name
      ? `z.infer<typeof ${responseSchemas[0].name}>`
      : "unknown";
    return `Promise<AsyncIterable<${streamItemType}>> | AsyncIterable<${streamItemType}>`;
  }
  if (route.responses.length <= 1) {
    return `Promise<${responseTypeName}> | ${responseTypeName}`;
  }
  return `Promise<${responseTypeName} | { status: number; body?: unknown }> | ${responseTypeName} | { status: number; body?: unknown }`;
}

function resolveHandlerArgs(route: RouteEntry, paramsSchemaName: string | null, bodySchemaName: string | null): string {
  const parts: string[] = [];
  if (paramsSchemaName) {
    parts.push(`params: z.infer<typeof ${paramsSchemaName}>`);
  }
  parts.push(`query: Record<string, string | string[] | undefined>`);
  if (route.method !== "GET" && route.method !== "HEAD") {
    const bodyType = bodySchemaName ? `z.infer<typeof ${bodySchemaName}>` : "unknown";
    parts.push(`body: ${bodyType}`);
  }
  return `args: ${formatObjectLiteral(parts, "    ", "  ")}`;
}

function buildLogicStub(route: RouteEntry): string {
  const handlerKey = `${route.method} ${route.path}`;
  const defaultStatus = resolveDefaultStatus(route.responses);
  if (route.kind === "sse" || route.kind === "stream") {
    return [
      `  "${handlerKey}": async function* (args) {`,
      `    // TODO: yield streaming payloads`,
      `  },`
    ].join("\n");
  }
  if (route.responses.length <= 1) {
    if (route.responses[0] && !route.responses[0].hasBody) {
      return `  "${handlerKey}": async (args) => undefined,`;
    }
    return `  "${handlerKey}": async (args) => ({ status: ${defaultStatus}, body: {} as any }),`;
  }
  return `  "${handlerKey}": async (args) => ({ status: ${defaultStatus}, body: {} as any }),`;
}

function buildRouteHelpers(): string {
  return [
    `function normalizeResponse<T>(value: T | { status: number; body?: unknown }, defaultStatus: number) {`,
    `  if (value && typeof value === "object" && "status" in value) {`,
    `    const record = value as { status?: unknown; body?: unknown };`,
    `    const hasBody = "body" in record;`,
    `    const onlyStatus = Object.keys(record).length === 1;`,
    `    if (typeof record.status === "number" && (hasBody || onlyStatus)) {`,
    `      return { status: record.status, body: record.body as T | undefined };`,
    `    }`,
    `  }`,
    `  return { status: defaultStatus, body: value as T };`,
    `}`,
    ``,
    `function coerceBooleanInput(value: unknown): unknown {`,
    `  if (typeof value === "boolean") {`,
    `    return value;`,
    `  }`,
    `  if (typeof value !== "string") {`,
    `    return value;`,
    `  }`,
    `  const normalized = value.trim().toLowerCase();`,
    `  if (normalized === "true" || normalized === "1" || normalized === "on" || normalized === "yes") {`,
    `    return true;`,
    `  }`,
    `  if (normalized === "false" || normalized === "0" || normalized === "off" || normalized === "no" || normalized === "") {`,
    `    return false;`,
    `  }`,
    `  return value;`,
    `}`,
    ``,
    `function coerceArrayInput(value: unknown): unknown {`,
    `  if (value == null || value === "") {`,
    `    return [];`,
    `  }`,
    `  if (Array.isArray(value)) {`,
    `    return value;`,
    `  }`,
    `  return [value];`,
    `}`,
    ``,
    `async function readFormBody(c: Context): Promise<Record<string, unknown>> {`,
    `  const formData = await c.req.formData();`,
    `  const result: Record<string, unknown> = {};`,
    `  for (const [key, value] of formData.entries()) {`,
    `    if (Object.prototype.hasOwnProperty.call(result, key)) {`,
    `      const existing = result[key];`,
    `      if (Array.isArray(existing)) {`,
    `        existing.push(value);`,
    `      } else {`,
    `        result[key] = [existing as unknown, value];`,
    `      }`,
    `    } else {`,
    `      result[key] = value;`,
    `    }`,
    `  }`,
    `  return result;`,
    `}`,
    ``,
    `async function readJsonBody(c: Context): Promise<unknown> {`,
    `  try {`,
    `    return await c.req.json();`,
    `  } catch {`,
    `    return undefined;`,
    `  }`,
    `}`,
    ``,
    `function createStreamResponse(value: AsyncIterable<unknown>, contentType: string): Response {`,
    `  const encoder = new TextEncoder();`,
    `  const iterator = value[Symbol.asyncIterator]();`,
    `  const stream = new ReadableStream({`,
    `    async pull(controller) {`,
    `      const { value: chunk, done } = await iterator.next();`,
    `      if (done) {`,
    `        controller.close();`,
    `        return;`,
    `      }`,
    `      const payload = contentType === "${SSE_MIME}"`,
    `        ? "data: " + JSON.stringify(chunk) + "\\n\\n"`,
    `        : JSON.stringify(chunk) + "\\n";`,
    `      controller.enqueue(encoder.encode(payload));`,
    `    }`,
    `  });`,
    `  return new Response(stream, { headers: { "Content-Type": contentType } });`,
    `}`
  ].join("\n");
}

async function resolveResponseSchema(payload: unknown): Promise<{
  schema?: JsonSchema;
  sample?: unknown;
  hasBody: boolean;
}> {
  if (payload === null || payload === undefined) {
    return { hasBody: false };
  }
  if (isJsonSchema(payload)) {
    return { schema: payload, hasBody: true };
  }
  const schema = await quicktypeSchema(payload);
  return { sample: payload, schema: schema ?? undefined, hasBody: true };
}

function isJsonSchema(value: unknown): value is JsonSchema {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if ("$schema" in record) {
    return true;
  }
  if ("type" in record && ("properties" in record || "items" in record || "oneOf" in record || "anyOf" in record)) {
    return true;
  }
  return false;
}

async function quicktypeSchema(sample: unknown): Promise<JsonSchema | null> {
  try {
    const { quicktype, InputData, jsonInputForTargetLanguage } = await import("quicktype-core");
    const jsonInput = jsonInputForTargetLanguage("schema");
    await jsonInput.addSource({
      name: "Response",
      samples: [JSON.stringify(sample)]
    });
    const inputData = new InputData();
    inputData.addInput(jsonInput);
    const result = await quicktype({ inputData, lang: "schema" });
    const content = result.lines.join("\n");
    const parsed = JSON.parse(content);
    return parsed as JsonSchema;
  } catch (error) {
    console.warn("[hytde] quicktype inference failed", {
      error: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}

function jsonSchemaToZod(schema?: JsonSchema): string {
  if (!schema) {
    return "z.any()";
  }
  return schemaToZod(schema);
}

function schemaToZod(schema: JsonSchema): string {
  const record = schema as Record<string, unknown>;
  if (record.anyOf && Array.isArray(record.anyOf)) {
    return `z.union([${record.anyOf.map((item) => schemaToZod(item as JsonSchema)).join(", ")}])`;
  }
  if (record.oneOf && Array.isArray(record.oneOf)) {
    return `z.union([${record.oneOf.map((item) => schemaToZod(item as JsonSchema)).join(", ")}])`;
  }
  if (record.allOf && Array.isArray(record.allOf)) {
    return record.allOf
      .map((item) => schemaToZod(item as JsonSchema))
      .reduce((acc, next) => `z.intersection(${acc}, ${next})`);
  }
  if (record.enum && Array.isArray(record.enum)) {
    const values = record.enum;
    if (values.length === 1 && values[0] === true && record["x-hytde-coerce"] === true) {
      return `z.preprocess(coerceBooleanInput, z.literal(true))`;
    }
    if (values.length === 1) {
      return `z.literal(${JSON.stringify(values[0])})`;
    }
    const allStrings = values.every((value) => typeof value === "string");
    if (allStrings) {
      const literals = values.map((value) => JSON.stringify(value)).join(", ");
      return `z.enum([${literals}])`;
    }
    const literals = values.map((value) => `z.literal(${JSON.stringify(value)})`).join(", ");
    return `z.union([${literals}])`;
  }
  const type = record.type;
  if (Array.isArray(type)) {
    const parts = type.map((item) => schemaToZod({ ...record, type: item })).join(", ");
    return `z.union([${parts}])`;
  }
  const nullable = record.nullable === true;
  let base = "z.any()";
  if (type === "string") {
    if (record.format === "binary") {
      base = "z.instanceof(File)";
    } else if (record.format === "date") {
      base = "z.coerce.date()";
    } else {
      base = "z.string()";
    }
    const minLength = typeof record.minLength === "number" ? record.minLength : null;
    if (minLength != null && minLength > 0 && base === "z.string()") {
      base = `z.string().min(${minLength})`;
    }
  } else if (type === "number") {
    const shouldCoerce = record["x-hytde-coerce"] === true;
    base = shouldCoerce ? "z.coerce.number()" : "z.number()";
  } else if (type === "integer") {
    base = "z.number().int()";
  } else if (type === "boolean") {
    base = "z.boolean()";
    if (record["x-hytde-coerce"] === true) {
      base = `z.preprocess(coerceBooleanInput, ${base})`;
    }
    if (record["x-hytde-default-false"] === true) {
      base = `${base}.default(false)`;
    }
  } else if (type === "null") {
    base = "z.null()";
  } else if (type === "array") {
    const items = record.items && typeof record.items === "object" ? schemaToZod(record.items as JsonSchema) : "z.any()";
    base = `z.array(${items})`;
    if (record["x-hytde-coerce-array"] === true) {
      base = `z.preprocess(coerceArrayInput, ${base})`;
    }
    const minItems = typeof record.minItems === "number" ? record.minItems : null;
    if (minItems != null && minItems > 0) {
      base = `${base}.min(${minItems})`;
    }
    if (record["x-hytde-default-empty-array"] === true) {
      base = `${base}.default([])`;
    }
  } else if (type === "object" || record.properties) {
    const properties = (record.properties as Record<string, JsonSchema>) ?? {};
    const required = new Set(Array.isArray(record.required) ? (record.required as string[]) : []);
    const entries = Object.entries(properties).map(([key, value]) => {
      const zod = schemaToZod(value);
      if (required.has(key)) {
        return `${JSON.stringify(key)}: ${zod}`;
      }
      return isNullableSchema(value)
        ? `${JSON.stringify(key)}: ${zod}`
        : `${JSON.stringify(key)}: ${zod}.optional()`;
    });
    const shape = formatObjectLiteral(entries, "  ");
    if (record.additionalProperties === true) {
      base = `z.looseObject(${shape})`;
    } else if (record.additionalProperties === false) {
      base = `z.strictObject(${shape})`;
    } else {
      base = `z.object(${shape})`;
    }
  }
  if (nullable && base !== "z.null()") {
    if (record["x-hytde-default-null"] === true) {
      return `${base}.nullable().default(null)`;
    }
    return `${base}.nullable()`;
  }
  return base;
}

function isNullableSchema(schema: JsonSchema): boolean {
  const record = schema as Record<string, unknown>;
  if (record.nullable === true) {
    return true;
  }
  const type = record.type;
  if (Array.isArray(type)) {
    return type.includes("null");
  }
  if (record.anyOf && Array.isArray(record.anyOf)) {
    return record.anyOf.some((item) => isNullableSchema(item as JsonSchema));
  }
  if (record.oneOf && Array.isArray(record.oneOf)) {
    return record.oneOf.some((item) => isNullableSchema(item as JsonSchema));
  }
  return type === "null";
}

function resolveUrlTemplate(template: string, htmlPath: string, rootDir: string): { path: string; params: string[] } | null {
  const trimmed = template.trim();
  if (!trimmed) {
    return null;
  }
  const [pathPart] = trimmed.split("?");
  let path = pathPart;
  if (path.includes("://")) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  if (!path.startsWith("/")) {
    const resolved = resolve(dirname(htmlPath), path);
    path = `/${toPosixPath(relative(rootDir, resolved))}`;
  }
  const { templatePath, params } = normalizeTemplateParams(path);
  return { path: templatePath, params };
}

function normalizeMockPattern(pattern: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = pattern.replace(/\[([^\]]+)\]/g, (_match, name) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path, params };
}

function normalizeTemplateParams(path: string): { templatePath: string; params: string[] } {
  const params: string[] = [];
  const templatePath = path.replace(/\{([^}]+)\}/g, (_match, token) => {
    const name = normalizeParamName(token);
    params.push(name);
    return `{${name}}`;
  });
  return { templatePath: templatePath, params };
}

function normalizeParamName(token: string): string {
  const base = token.split("|>")[0]?.trim() ?? token;
  const matches = base.match(/[A-Za-z_$][\w$]*/g);
  if (!matches || matches.length === 0) {
    return "param";
  }
  return matches[matches.length - 1];
}

function formatObjectLiteral(entries: string[], entryIndent: string, closingIndent = ""): string {
  if (entries.length === 0) {
    return "{}";
  }
  return [
    "{",
    ...entries.map((entry, index) => `${entryIndent}${entry}${index < entries.length - 1 ? "," : ""}`),
    `${closingIndent}}`
  ].join("\n");
}

function normalizePathParams(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function extractPathParams(path: string): string[] {
  const params: string[] = [];
  const regex = /\{([^}]+)\}/g;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(path))) {
    params.push(match[1]);
  }
  return params;
}

function resolveResponseContentType(kind: RouteKind): string {
  if (kind === "sse") {
    return SSE_MIME;
  }
  if (kind === "stream") {
    return STREAM_MIME;
  }
  return JSON_MIME;
}

function describeStatus(status: number): string {
  if (status === 204) {
    return "No Content";
  }
  if (status >= 200 && status < 300) {
    return "OK";
  }
  return "Error";
}

function upsertResponse(responses: RouteResponse[], next: RouteResponse): void {
  const existing = responses.find((entry) => entry.status === next.status);
  if (existing) {
    existing.schema = next.schema ?? existing.schema;
    existing.sample = next.sample ?? existing.sample;
    existing.hasBody = next.hasBody;
    return;
  }
  responses.push(next);
}

function resolveDefaultStatus(responses: RouteResponse[]): number {
  if (responses.length === 0) {
    return 200;
  }
  const sorted = [...responses].sort((a, b) => a.status - b.status);
  return sorted[0].status;
}

function ensureRouteEntry(routeMap: Map<string, RouteEntry>, entry: RouteEntry): RouteEntry {
  const key = buildRouteKey(entry.method, entry.path);
  const existing = routeMap.get(key);
  if (existing) {
    return existing;
  }
  routeMap.set(key, entry);
  return entry;
}

function mergeRouteKind(a: RouteKind, b: RouteKind): RouteKind {
  if (a === "sse" || b === "sse") {
    return "sse";
  }
  if (a === "stream" || b === "stream") {
    return "stream";
  }
  return a;
}

function mergeRouteParams(entry: RouteEntry, params: string[]): void {
  if (!params || params.length === 0) {
    return;
  }
  const next = new Set(entry.params);
  for (const param of params) {
    next.add(param);
  }
  entry.params = Array.from(next);
}

function buildRouteKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

function ensureLeadingSlash(path: string): string {
  if (!path) {
    return "";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

function fileBaseName(filePath: string): string {
  const base = basename(filePath);
  return base.replace(extname(base), "");
}

function toPosixPath(value: string): string {
  return value.split("\\").join("/");
}

function toPascalCase(value: string): string {
  return value
    .split(/[^A-Za-z0-9]+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function toCamelCase(value: string): string {
  const pascal = toPascalCase(value);
  return pascal ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : "handlers";
}

function routeIdentifier(method: string, path: string): string {
  const raw = `${method.toLowerCase()}_${path.replace(/[{}]/g, "")}`;
  return toPascalCase(raw);
}

function defaultLogicPath(routePath: string): string {
  if (routePath.endsWith(".ts")) {
    return routePath.replace(/\.ts$/, ".logic.ts");
  }
  return `${routePath}.logic.ts`;
}

function toRelativeImport(from: string, to: string): string {
  const fromDir = dirname(from);
  let relativePath = toPosixPath(relative(fromDir, to));
  if (!relativePath.startsWith(".")) {
    relativePath = `./${relativePath}`;
  }
  return relativePath.replace(/\.ts$/, "");
}

function toRelativeImportJs(from: string, to: string): string {
  const base = toRelativeImport(from, to);
  return base.endsWith(".js") ? base : `${base}.js`;
}

function parseHtmlDocument(html: string): Document {
  const { document, window } = parseHTML(html);
  ensureDomGlobals(window);
  return document as unknown as Document;
}

function buildFormRequestSchema(
  form: HTMLFormElement
): { schema: JsonSchema | null; contentType: string } | null {
  const elements = Array.from(form.querySelectorAll("input, select, textarea"));
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const radioGroups = new Map<string, { required: boolean }>();
  let hasFile = false;

  for (const element of elements) {
    if (!(element instanceof Element)) {
      continue;
    }
    if (element.hasAttribute("disabled")) {
      continue;
    }
    const name = (element.getAttribute("name") ?? "").trim();
    if (!name) {
      continue;
    }
    const inputType = element instanceof HTMLInputElement ? (element.getAttribute("type") ?? "").toLowerCase() : "";
    if (inputType === "file") {
      hasFile = true;
      break;
    }
  }

  for (const element of elements) {
    if (!(element instanceof Element)) {
      continue;
    }
    const name = (element.getAttribute("name") ?? "").trim();
    if (!name) {
      continue;
    }
    if (element.hasAttribute("disabled")) {
      continue;
    }
    const requiredAttr = element.hasAttribute("required");
    const overrideType = element.getAttribute("hy-type")?.trim().toLowerCase() ?? "";
    const inputType = element instanceof HTMLInputElement ? (element.getAttribute("type") ?? "").toLowerCase() : "";

    if (inputType === "submit" || inputType === "button" || inputType === "reset" || inputType === "image") {
      continue;
    }

    const isMultipleAttr = element.hasAttribute("multiple");
    const isMultiple =
      (element instanceof HTMLSelectElement && (element.multiple || isMultipleAttr)) ||
      (element instanceof HTMLInputElement && (element.multiple || isMultipleAttr));

    if (element instanceof HTMLInputElement && inputType === "file") {
      hasFile = true;
      const schema: JsonSchema = isMultiple
        ? { type: "array", items: { type: "string", format: "binary" } }
        : { type: "string", format: "binary" };
      properties[name] = schema;
      if (requiredAttr && !required.includes(name)) {
        required.push(name);
      }
      continue;
    }

    if (element instanceof HTMLInputElement && inputType === "radio") {
      const group = radioGroups.get(name) ?? { required: false };
      group.required ||= requiredAttr;
      radioGroups.set(name, group);
      continue;
    }

    let schema: JsonSchema = { type: "string" };
    if (overrideType === "number" || inputType === "number") {
      const numberSchema: JsonSchema = requiredAttr ? { type: "number" } : { type: "number", nullable: true };
      if (hasFile) {
        (numberSchema as Record<string, unknown>)["x-hytde-coerce"] = true;
      }
      if (!requiredAttr) {
        (numberSchema as Record<string, unknown>)["x-hytde-default-null"] = true;
      }
      schema = numberSchema;
    } else if (inputType === "date") {
      schema = requiredAttr
        ? { type: "string", format: "date" }
        : { type: "string", format: "date", nullable: true };
      if (!requiredAttr) {
        (schema as Record<string, unknown>)["x-hytde-default-null"] = true;
      }
    } else if (element instanceof HTMLInputElement && inputType === "checkbox") {
      schema = requiredAttr ? { type: "boolean", enum: [true] } : { type: "boolean" };
      if (hasFile) {
        (schema as Record<string, unknown>)["x-hytde-coerce"] = true;
      }
      if (!requiredAttr) {
        (schema as Record<string, unknown>)["x-hytde-default-false"] = true;
      }
    } else if (element instanceof HTMLSelectElement && isMultiple) {
      schema = requiredAttr
        ? { type: "array", items: { type: "string" }, minItems: 1 }
        : { type: "array", items: { type: "string" } };
      if (hasFile) {
        (schema as Record<string, unknown>)["x-hytde-coerce-array"] = true;
      }
      if (!requiredAttr) {
        (schema as Record<string, unknown>)["x-hytde-default-empty-array"] = true;
      }
    } else if (element instanceof HTMLSelectElement) {
      schema = requiredAttr ? { type: "string", minLength: 1 } : { type: "string", nullable: true };
      if (!requiredAttr) {
        (schema as Record<string, unknown>)["x-hytde-default-null"] = true;
      }
    } else if (element instanceof HTMLInputElement && isMultiple) {
      schema = requiredAttr
        ? { type: "array", items: { type: "string" }, minItems: 1 }
        : { type: "array", items: { type: "string" } };
      if (hasFile) {
        (schema as Record<string, unknown>)["x-hytde-coerce-array"] = true;
      }
      if (!requiredAttr) {
        (schema as Record<string, unknown>)["x-hytde-default-empty-array"] = true;
      }
    } else if (requiredAttr) {
      schema = { type: "string", minLength: 1 };
    }

    properties[name] = schema;
    if (!required.includes(name)) {
      required.push(name);
    }
  }

  for (const [name, group] of radioGroups.entries()) {
    const schema = group.required ? { type: "string", minLength: 1 } : { type: "string", nullable: true };
    if (!group.required) {
      (schema as Record<string, unknown>)["x-hytde-default-null"] = true;
    }
    properties[name] = schema;
    if (!required.includes(name)) {
      required.push(name);
    }
  }

  if (Object.keys(properties).length === 0) {
    return null;
  }
  const schema: JsonSchema = { type: "object", properties, additionalProperties: true };
  if (required.length > 0) {
    schema.required = required;
  }
  const contentType = hasFile ? "multipart/form-data" : JSON_MIME;
  return { schema, contentType };
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(target: string): Promise<unknown> {
  const content = await readFile(target, "utf8").catch(() => null);
  if (!content) {
    return null;
  }
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function resolveFixturePath(value: string, htmlPath: string, rootDir: string): string | null {
  if (!value) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:/.test(value)) {
    return null;
  }
  if (value.startsWith("/")) {
    const resolved = resolve(rootDir, value.slice(1));
    return isFileSync(resolved) ? resolved : null;
  }
  const candidate = resolve(dirname(htmlPath), value);
  return isFileSync(candidate) ? candidate : null;
}

function isFileSync(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

async function writeFileSafely(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

async function collectScriptEntries(rootDir: string, inputPaths?: string[]): Promise<string[]> {
  const targets = inputPaths && inputPaths.length > 0 ? inputPaths : ["src"];
  const results: string[] = [];
  for (const target of targets) {
    const resolved = resolve(rootDir, target);
    const info = await stat(resolved).catch(() => null);
    if (!info) {
      continue;
    }
    if (info.isDirectory()) {
      await walkScriptEntries(resolved, results);
      continue;
    }
    if (info.isFile() && isScriptFile(resolved)) {
      results.push(resolved);
    }
  }
  return results;
}

async function walkScriptEntries(dir: string, results: string[]): Promise<void> {
  const entries = await readDirSafe(dir);
  for (const entry of entries) {
    const nextPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === "dist" ||
        entry.name.startsWith("dist-")
      ) {
        continue;
      }
      await walkScriptEntries(nextPath, results);
      continue;
    }
    if (entry.isFile() && isScriptFile(entry.name)) {
      results.push(nextPath);
    }
  }
}

function isScriptFile(filePath: string): boolean {
  if (filePath.endsWith(".d.ts") || filePath.endsWith(".d.tsx")) {
    return false;
  }
  return (
    filePath.endsWith(".ts") ||
    filePath.endsWith(".tsx") ||
    filePath.endsWith(".js") ||
    filePath.endsWith(".jsx") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  );
}

async function readDirSafe(baseDir: string): Promise<Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>> {
  try {
    return await readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function parseMswRoutes(content: string): MswRouteCandidate[] {
  const results: MswRouteCandidate[] = [];
  const regex = /\b(?:rest|http)\.(get|post|put|patch|delete)\s*\(\s*([`'"])(.*?)\2/g;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(content))) {
    const method = match[1].toUpperCase();
    const path = match[3];
    if (!path || path.includes("${")) {
      continue;
    }
    if (path.startsWith("http")) {
      try {
        const url = new URL(path);
        results.push({ method, path: url.pathname });
        continue;
      } catch {
        continue;
      }
    }
    results.push({ method, path: ensureLeadingSlash(path) });
  }
  return results;
}

function ensureDomGlobals(window: {
  Element?: unknown;
  Document?: unknown;
  Node?: unknown;
  HTMLElement?: unknown;
  HTMLFormElement?: unknown;
  HTMLInputElement?: unknown;
  HTMLSelectElement?: unknown;
  HTMLTextAreaElement?: unknown;
  HTMLScriptElement?: unknown;
  HTMLLinkElement?: unknown;
  HTMLButtonElement?: unknown;
  HTMLOptionElement?: unknown;
  HTMLImageElement?: unknown;
  HTMLAnchorElement?: unknown;
  HTMLTemplateElement?: unknown;
  HTMLTableElement?: unknown;
  HTMLTableRowElement?: unknown;
  HTMLTableSectionElement?: unknown;
  HTMLTableCellElement?: unknown;
}): void {
  const scope = globalThis as typeof globalThis & Record<string, unknown>;
  const globals: Array<[string, unknown]> = [
    ["Element", window.Element],
    ["Document", window.Document],
    ["Node", window.Node],
    ["HTMLElement", window.HTMLElement],
    ["HTMLFormElement", window.HTMLFormElement],
    ["HTMLInputElement", window.HTMLInputElement],
    ["HTMLSelectElement", window.HTMLSelectElement],
    ["HTMLTextAreaElement", window.HTMLTextAreaElement],
    ["HTMLScriptElement", window.HTMLScriptElement],
    ["HTMLLinkElement", window.HTMLLinkElement],
    ["HTMLButtonElement", window.HTMLButtonElement],
    ["HTMLOptionElement", window.HTMLOptionElement],
    ["HTMLImageElement", window.HTMLImageElement],
    ["HTMLAnchorElement", window.HTMLAnchorElement],
    ["HTMLTemplateElement", window.HTMLTemplateElement],
    ["HTMLTableElement", window.HTMLTableElement],
    ["HTMLTableRowElement", window.HTMLTableRowElement],
    ["HTMLTableSectionElement", window.HTMLTableSectionElement],
    ["HTMLTableCellElement", window.HTMLTableCellElement]
  ];
  for (const [name, value] of globals) {
    if (value && !(name in scope)) {
      scope[name] = value;
    }
  }
}

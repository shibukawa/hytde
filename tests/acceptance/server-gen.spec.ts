import { test, expect } from "@playwright/test";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { spawn, type ChildProcess } from "node:child_process";
import type hyTdeType from "../../packages/vite-plugin/dist/index.js";

let fixtureRoot = "";
let outDir = "";
let serverProc: ChildProcess | null = null;
let serverPort = 0;
let hyTde: hyTdeType;
let shouldRun = false;

test.describe("server gen", () => {
  test.beforeAll(async ({}, testInfo) => {
    shouldRun = testInfo.project.name === "runtime-vite";
    if (!shouldRun) {
      return;
    }
    fixtureRoot = resolve(process.cwd(), "tests/fixtures/server-gen");
    outDir = resolve(process.cwd(), "tmp/server-gen");
    for (const legacy of [
      "tests/fixtures/server-gen-runtime-vite",
      "tests/fixtures/server-gen-runtime-vite-path",
      "tests/fixtures/server-gen-precompiled",
      "tests/fixtures/server-gen-ssr",
      "tmp/server-gen-runtime-vite",
      "tmp/server-gen-runtime-vite-path",
      "tmp/server-gen-precompiled",
      "tmp/server-gen-ssr"
    ]) {
      await rm(resolve(process.cwd(), legacy), { recursive: true, force: true });
    }
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
    await ensurePluginBuilt();
    hyTde = await loadPlugin();
    await setupFixture();
    await buildFixture();
    await assertGeneratedFormSchema();
    await writeLogicImplementation();
    await compileServer();
    ({ proc: serverProc, port: serverPort } = await startServer());
  });

  test.afterAll(async () => {
    if (!shouldRun) {
      return;
    }
    if (serverProc) {
      serverProc.kill();
    }
  });

  test("ユーザー一覧を取得できること", async ({ request }, testInfo) => {
    test.skip(testInfo.project.name !== "runtime-vite");
    const response = await request.get(`http://127.0.0.1:${serverPort}/api/users/42`);

    expect(response.ok()).toBeTruthy();
    expect(response.status()).toBe(200);

    const body = await response.json();
    expect(body).toEqual(
      expect.objectContaining({
        ok: true,
        name: "42"
      })
    );
  });

  test("POSTで正常/エラーが分岐すること", async ({ request }, testInfo) => {
    test.skip(testInfo.project.name !== "runtime-vite");
    const validBody = {
      name: "demo",
      nameRequired: "must",
      age: null,
      ageRequired: 21,
      startDate: null,
      startDateRequired: "2026-02-05",
      agree: false,
      agreeRequired: true,
      role: null,
      roleRequired: "admin",
      tags: [],
      tagsRequired: ["a"],
      status: null,
      statusRequired: "active",
      score: null,
      scoreRequired: 10
    };
    const okResponse = await request.post(`http://127.0.0.1:${serverPort}/api/users/42`, {
      data: validBody
    });
    expect(okResponse.status()).toBe(200);
    expect(await okResponse.json()).toEqual(expect.objectContaining({ ok: true }));

    const errorResponse = await request.post(`http://127.0.0.1:${serverPort}/api/users/42`, {
      data: { ...validBody, error: true }
    });
    expect(errorResponse.status()).toBe(422);
    expect(await errorResponse.json()).toEqual(expect.objectContaining({ error: "invalid" }));
  });

  test("streaming(SSE/stream)ルートが応答すること", async ({ request }, testInfo) => {
    test.skip(testInfo.project.name !== "runtime-vite");

    const streamResponse = await request.get(`http://127.0.0.1:${serverPort}/api/users/42/stream`);
    expect(streamResponse.ok()).toBeTruthy();
    expect(streamResponse.headers()["content-type"] ?? "").toContain("application/x-ndjson");
    const streamBody = await streamResponse.text();
    expect(streamBody).toContain("\"kind\":\"stream\"");

    const sseResponse = await request.get(`http://127.0.0.1:${serverPort}/api/users/42/events`);
    expect(sseResponse.ok()).toBeTruthy();
    expect(sseResponse.headers()["content-type"] ?? "").toContain("text/event-stream");
    const sseBody = await sseResponse.text();
    expect(sseBody).toContain("data:");
    expect(sseBody).toContain("\"kind\":\"sse\"");
  });

  test("multipartフォームの型変換が動作すること", async ({ request }, testInfo) => {
    test.skip(testInfo.project.name !== "runtime-vite");
    const uploadResponse = await request.post(`http://127.0.0.1:${serverPort}/api/users/42/upload`, {
      multipart: {
        file: {
          name: "sample.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("hello")
        },
        count: "7",
        agree: "on",
        tags: "a"
      }
    });
    expect(uploadResponse.status()).toBe(200);
    expect(await uploadResponse.json()).toEqual(expect.objectContaining({ ok: true }));
  });
});

async function ensurePluginBuilt() {
  const distPath = resolve(process.cwd(), "packages/vite-plugin/dist/index.js");
  const srcCandidates = [
    resolve(process.cwd(), "packages/vite-plugin/src/index.ts"),
    resolve(process.cwd(), "packages/vite-plugin/src/server-codegen.ts")
  ];
  try {
    const distInfo = await stat(distPath);
    const srcInfos = await Promise.all(
      srcCandidates.map(async (candidate) => {
        try {
          return await stat(candidate);
        } catch {
          return null;
        }
      })
    );
    const latestSrc = srcInfos.reduce((latest, info) => {
      if (!info) {
        return latest;
      }
      return !latest || info.mtimeMs > latest ? info.mtimeMs : latest;
    }, 0);
    if (!latestSrc || distInfo.mtimeMs >= latestSrc) {
      return;
    }
  } catch {
    // fall through to build
  }
  await runCommand("npm", ["run", "build", "-w", "packages/vite-plugin"], process.cwd());
}

async function loadPlugin() {
  const distPath = resolve(process.cwd(), "packages/vite-plugin/dist/index.js");
  const { default: plugin } = await import(pathToFileURL(distPath).href);
  return plugin;
}

async function setupFixture() {
  await rm(fixtureRoot, { recursive: true, force: true });
  await mkdir(resolve(fixtureRoot, "server/routes"), { recursive: true });
  await mkdir(resolve(fixtureRoot, "public/mocks"), { recursive: true });

  const html = `<!DOCTYPE html>
<html>
  <head>
    <meta name="hy-mock" content="pattern=/api/users/[userId] path=/public/mocks/user.json" />
    <meta name="hy-mock" content="pattern=/api/users/[userId] path=/public/mocks/user-error.json method=POST status=422" />
  </head>
  <body>
    <form hy-post="/api/users/{userId}">
      <input name="name" />
      <input name="nameRequired" required />
      <input name="age" type="number" />
      <input name="ageRequired" type="number" required />
      <input name="startDate" type="date" />
      <input name="startDateRequired" type="date" required />
      <input name="agree" type="checkbox" />
      <input name="agreeRequired" type="checkbox" required />
      <select name="role">
        <option value="" selected></option>
        <option value="admin">admin</option>
      </select>
      <select name="roleRequired" required>
        <option value="">choose</option>
        <option value="admin">admin</option>
      </select>
      <select name="tags" multiple>
        <option value="a">a</option>
        <option value="b">b</option>
      </select>
      <select name="tagsRequired" multiple required>
        <option value="a">a</option>
        <option value="b">b</option>
      </select>
      <input type="radio" name="status" value="active" />
      <input type="radio" name="status" value="inactive" />
      <input type="radio" name="statusRequired" value="active" required />
      <input type="radio" name="statusRequired" value="inactive" required />
      <input name="score" type="text" hy-type="number" />
      <input name="scoreRequired" type="text" hy-type="number" required />
    </form>
    <section>
      <hy-get-stream src="/api/users/{userId}/stream" store="streamItems"></hy-get-stream>
    </section>
    <section>
      <hy-sse src="/api/users/{userId}/events" store="eventItems"></hy-sse>
    </section>
    <form hy-post="/api/users/{userId}/upload" enctype="multipart/form-data">
      <input name="file" type="file" required />
      <input name="count" type="number" />
      <input name="agree" type="checkbox" />
      <select name="tags" multiple>
        <option value="a">a</option>
        <option value="b">b</option>
      </select>
    </form>
    <div hy-get="/api/users/{userId}"></div>
  </body>
</html>
`;

  await writeFile(resolve(fixtureRoot, "index.html"), html);
  await writeFile(resolve(fixtureRoot, "public/mocks/user.json"), JSON.stringify({ ok: true, name: "demo" }));
  await writeFile(resolve(fixtureRoot, "public/mocks/user-error.json"), JSON.stringify({ error: "invalid" }));
  await writeFile(
    resolve(fixtureRoot, "package.json"),
    JSON.stringify({ name: "server-gen-fixture", type: "module" }, null, 2)
  );
}

async function buildFixture() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await build({
    root: fixtureRoot,
    logLevel: "silent",
    plugins: hyTde({
      inputPaths: ["index.html"],
      genServer: {
        enabled: true,
        entryFile: "server/server.ts",
        routeGroups: [{ match: "/api/users", path: "server/routes/user.ts" }]
      }
    }),
    build: {
      outDir,
      emptyOutDir: true
    }
  });
}

async function assertGeneratedFormSchema() {
  const routePath = resolve(fixtureRoot, "server/routes/user.ts");
  const source = await readFile(routePath, "utf8");
  const expectations = [
    "\"name\": z.string()",
    "\"nameRequired\": z.string().min(1)",
    "\"age\": z.number().nullable()",
    "\"ageRequired\": z.number()",
    "\"startDate\": z.coerce.date().nullable()",
    "\"startDateRequired\": z.coerce.date()",
    "\"agree\": z.boolean()",
    "\"agreeRequired\": z.literal(true)",
    "\"role\": z.string().nullable()",
    "\"roleRequired\": z.string().min(1)",
    "\"tags\": z.array(z.string())",
    "\"tagsRequired\": z.array(z.string()).min(1)",
    "\"status\": z.string().nullable()",
    "\"statusRequired\": z.string().min(1)",
    "\"score\": z.number().nullable()",
    "\"scoreRequired\": z.number()"
  ];
  for (const expected of expectations) {
    expect(source).toContain(expected);
  }
  expect(source).toContain(`const PostApiUsersUserIdUploadBodySchema = z.looseObject({`);
  expect(source).toContain(`"file": z.instanceof(File)`);
  expect(source).toContain(`"count": z.coerce.number().nullable().default(null)`);
  expect(source).toContain(`"agree": z.preprocess(coerceBooleanInput, z.boolean()).default(false)`);
  expect(source).toContain(`"tags": z.preprocess(coerceArrayInput, z.array(z.string())).default([])`);
  expect(source).toContain(`body: PostApiUsersUserIdUploadBodySchema.parse(await readFormBody(c))`);
  expect(source).toContain(`app.get("/api/users/:userId/stream"`);
  expect(source).toContain(`createStreamResponse(result, "application/x-ndjson")`);
  expect(source).toContain(`app.get("/api/users/:userId/events"`);
  expect(source).toContain(`createStreamResponse(result, "text/event-stream")`);
}

async function writeLogicImplementation() {
  const logicPath = resolve(fixtureRoot, "server/routes/user.logic.ts");
  const content = `import type { UserHandlerImplementation } from "./user";

export const userHandlers: UserHandlerImplementation = {
  "GET /api/users/{userId}": async ({ params }) => ({ ok: true, name: params.userId }),
  "POST /api/users/{userId}": async ({ body }) => {
    const data = body ?? {};
    if (data && typeof data === "object" && "error" in data) {
      return { status: 422, body: { error: "invalid" } };
    }
    return { status: 200, body: { ok: true } };
  },
  "GET /api/users/{userId}/stream": async function* ({ params }) {
    yield { kind: "stream", id: params.userId, seq: 1 };
    yield { kind: "stream", id: params.userId, seq: 2 };
  },
  "GET /api/users/{userId}/events": async function* ({ params }) {
    yield { kind: "sse", id: params.userId, seq: 1 };
    yield { kind: "sse", id: params.userId, seq: 2 };
  },
  "POST /api/users/{userId}/upload": async ({ body }) => {
    const data = body as {
      file: File;
      count: number | null;
      agree: boolean;
      tags: string[];
    };
    if (!(data.file instanceof File)) {
      return { status: 422, body: { error: "file" } };
    }
    if (data.count !== 7) {
      return { status: 422, body: { error: "count" } };
    }
    if (data.agree !== true) {
      return { status: 422, body: { error: "agree" } };
    }
    if (!Array.isArray(data.tags) || data.tags[0] !== "a") {
      return { status: 422, body: { error: "tags" } };
    }
    return { status: 200, body: { ok: true } };
  }
};
`;
  await writeFile(logicPath, content);
}

async function compileServer() {
  const tsconfigPath = resolve(fixtureRoot, "tsconfig.server.json");
  const config = {
    compilerOptions: {
      target: "ES2020",
      module: "ESNext",
      moduleResolution: "Bundler",
      outDir: "server-dist",
      rootDir: "server",
      types: ["node"],
      strict: true,
      skipLibCheck: true
    },
    include: ["server/**/*.ts"]
  };
  await writeFile(tsconfigPath, JSON.stringify(config, null, 2));
  const tscPath = resolve(process.cwd(), "node_modules/typescript/bin/tsc");
  try {
    await access(tscPath);
  } catch {
    throw new Error(`TypeScript compiler not found at ${tscPath}`);
  }
  await runCommand(process.execPath, [tscPath, "-p", tsconfigPath], fixtureRoot);
}

async function writeServerRunner() {
  const runnerPath = resolve(fixtureRoot, "server/runner.mjs");
  const content = `import http from "node:http";
import { app } from "../server-dist/server.js";

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    try {
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: body && req.method && !["GET", "HEAD"].includes(req.method) ? body : undefined
      });
      const response = await app.fetch(request, { addr: { hostname: "127.0.0.1" } });
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      const buf = await response.arrayBuffer();
      res.end(Buffer.from(buf));
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
});

const port = Number(process.env.PORT ?? 0);
server.listen(port, () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  console.log(String(actual));
});
`;
  await writeFile(runnerPath, content);
}

async function startServer() {
  await writeServerRunner();
  return await new Promise((resolvePromise, reject) => {
    const proc = spawn(process.execPath, ["server/runner.mjs"], {
      cwd: fixtureRoot,
      env: { ...process.env, PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let resolved = false;
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      const text = String(chunk).trim();
      const port = Number(text);
      if (!resolved && Number.isFinite(port)) {
        resolved = true;
        resolvePromise({ proc, port });
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    proc.on("error", (error) => {
      if (!resolved) {
        reject(error);
      }
    });
    proc.on("close", (code) => {
      if (!resolved && code && stderr) {
        reject(new Error(stderr));
      }
    });
  });
}

async function runCommand(command, args, cwd) {
  await new Promise((resolvePromise, reject) => {
    const proc = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let stdout = "";
    proc.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    proc.on("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      const message = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
      reject(new Error(message || `command failed: ${command}`));
    });
    proc.on("error", reject);
  });
}

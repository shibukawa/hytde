import test from "node:test";
import assert from "node:assert/strict";
import { rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = process.cwd();

async function findRouteFile(rootDir) {
  const stack = [resolve(rootDir)];
  while (stack.length > 0) {
    const dir = stack.pop();
    const entries = await (await import("node:fs/promises")).readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") {
          continue;
        }
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (!entry.name.endsWith(".ts")) {
        continue;
      }
      if (entry.name === "server.ts" || entry.name.endsWith(".logic.ts")) {
        continue;
      }
      return fullPath;
    }
  }
  return null;
}

async function loadRunGenServer() {
  const distPath = resolve(repoRoot, "packages/vite-plugin/dist/server-codegen.js");
  const mod = await import(pathToFileURL(distPath).href);
  return mod.runGenServer;
}

async function setupFixture(dir, html) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, "index.html"), html);
}

test("form schema maps types and nullable/required rules", async () => {
  const fixtureRoot = resolve(repoRoot, "tmp/unit-form-schema");
  await setupFixture(
    fixtureRoot,
    `<!DOCTYPE html>
    <html>
      <body>
        <form hy-post="/api/users/{userId}">
          <input name="name" type="text" required />
          <input name="age" type="number" />
          <input name="score" type="text" hy-type="number" />
          <input name="dob" type="date" />
          <input name="agree" type="checkbox" required />
          <select name="role">
            <option value="" selected></option>
            <option value="admin">admin</option>
          </select>
          <select name="tags" multiple required>
            <option value="a">a</option>
          </select>
          <input type="radio" name="status" value="active" />
          <input type="radio" name="status" value="inactive" />
        </form>
      </body>
    </html>
    `
  );

  try {
    const runGenServer = await loadRunGenServer();
    await runGenServer(
      { enabled: true, entryFile: "server/server.ts" },
      fixtureRoot,
      [resolve(fixtureRoot, "index.html")]
    );

    const openapiPath = resolve(fixtureRoot, "server", "openapi.json");
    const openapi = JSON.parse(await readFile(openapiPath, "utf8"));
    const requestBody = openapi.paths["/api/users/{userId}"].post.requestBody;
    const schema = requestBody.content["application/json"].schema;

    assert.equal(schema.properties.name.minLength, 1);
    assert.equal(schema.properties.age.nullable, true);
    assert.equal(schema.properties.score.nullable, true);
    assert.equal(schema.properties.dob.format, "date");
    assert.equal(schema.properties.dob.nullable, true);
    assert.deepEqual(schema.properties.agree.enum, [true]);
    assert.equal(schema.properties.role.nullable, true);
    assert.equal(schema.properties.status.nullable, true);
    assert.equal(schema.properties.tags.minItems, 1);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("generated route uses zod schema and typed handler body", async () => {
  const fixtureRoot = resolve(repoRoot, "tmp/unit-form-schema-zod");
  await setupFixture(
    fixtureRoot,
    `<!DOCTYPE html>
    <html>
      <body>
        <form hy-post="/api/users/{userId}">
          <input name="name" type="text" required />
          <input name="age" type="number" />
          <input name="score" type="text" hy-type="number" />
          <input name="dob" type="date" />
          <input name="agree" type="checkbox" required />
          <select name="role">
            <option value="" selected></option>
            <option value="admin">admin</option>
          </select>
          <select name="tags" multiple required>
            <option value="a">a</option>
          </select>
          <input type="radio" name="status" value="active" />
          <input type="radio" name="status" value="inactive" />
        </form>
      </body>
    </html>
    `
  );

  try {
    const runGenServer = await loadRunGenServer();
    await runGenServer(
      { enabled: true, entryFile: "server/server.ts" },
      fixtureRoot,
      [resolve(fixtureRoot, "index.html")]
    );

    const routePath = await findRouteFile(fixtureRoot);
    assert.ok(routePath);
    const content = await readFile(routePath, "utf8");

    assert.ok(content.includes("BodySchema"));
    assert.ok(content.includes("z.string().min(1)"));
    assert.ok(content.includes("z.number().nullable()"));
    assert.ok(content.includes("z.literal(true)"));
    assert.ok(content.includes("z.array(z.string()).min(1)"));
    assert.ok(content.includes("z.string().nullable()"));
    assert.ok(content.includes("z.coerce.date().nullable()"));
    assert.ok(content.includes("body: z.infer<typeof"));
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("multipart form generates multipart requestBody and form parser", async () => {
  const fixtureRoot = resolve(repoRoot, "tmp/unit-form-schema-multipart");
  await setupFixture(
    fixtureRoot,
    `<!DOCTYPE html>
    <html>
      <body>
        <form hy-post="/api/upload">
          <input name="file" type="file" />
          <input name="count" type="number" />
          <input name="agree" type="checkbox" />
        </form>
      </body>
    </html>
    `
  );

  try {
    const runGenServer = await loadRunGenServer();
    await runGenServer(
      { enabled: true, entryFile: "server/server.ts" },
      fixtureRoot,
      [resolve(fixtureRoot, "index.html")]
    );

    const openapiPath = resolve(fixtureRoot, "server", "openapi.json");
    const openapi = JSON.parse(await readFile(openapiPath, "utf8"));
    const requestBody = openapi.paths["/api/upload"].post.requestBody;
    const contentTypes = Object.keys(requestBody.content);
    assert.ok(contentTypes.includes("multipart/form-data"));

    const routePath = await findRouteFile(fixtureRoot);
    assert.ok(routePath);
    const content = await readFile(routePath, "utf8");
    assert.ok(content.includes("readFormBody"));
    assert.ok(content.includes("z.instanceof(File)"));
    assert.ok(content.includes("z.coerce.number().nullable().default(null)"));
    assert.ok(content.includes("z.preprocess(coerceBooleanInput, z.boolean()).default(false)"));
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

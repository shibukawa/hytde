# HyTDE Vite Plugin

## Install

```bash
npm install -D @hytde/vite-plugin
```

## Usage

```ts
import { defineConfig } from "vite";
import hyTde from "@hytde/vite-plugin";

export default defineConfig({
  plugins: [
    ...hyTde({
      inputPaths: ["."],
      tailwindSupport: true
    })
  ]
});
```

## Server Codegen (genServer)

`genServer` generates an OpenAPI spec and a Hono server scaffold during build.

- `entryFile` defaults to `server.ts` (created only if missing).
- `openapi.json` is emitted next to the entry file.
- Route files are overwritten on each run.
- Logic scaffold files (`*.logic.ts`) are created once and never overwritten.
- If `routeGroups` is omitted, a single `api.ts` is generated that covers all paths.

```ts
export default defineConfig({
  plugins: [
    ...hyTde({
      genServer: {
        enabled: true,
        entryFile: "server.ts",
        extraEndpoints: ["openapi.extra.json"],
        routeGroups: [
          { match: "/api/user", path: "server/routes/user.ts" },
          { match: "/api/department", path: "server/routes/department.ts" },
          { match: "/api/auth", path: "server/routes/auth.ts" }
        ]
      }
    })
  ]
});
```

`routeGroups.match` accepts a path prefix (e.g. `/api/auth`) or a regex string like `"/^\\/api\\/auth/"`.

Example `hy-mock` pattern for path params:

```html
<meta name="hy-mock" content="pattern=/api/users/[userId] path=/mocks/user.json" />
```

## Tailwind CSS v4

`tailwindSupport` enables Tailwind v4 processing in precompiled/SSR builds.
Standalone builds keep using the CDN script and ignore this option.

- `tailwindSupport: true`
  - Registers a virtual stylesheet with `@import "tailwindcss"`.
- `tailwindSupport: "src/styles.css"`
  - Uses the provided CSS file and validates it contains `@import "tailwindcss"`.

This plugin works alongside the official Vite Tailwind plugin (`@tailwindcss/vite`).

```ts
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [
    tailwindcss(),
    ...hyTde({ tailwindSupport: "src/styles.css" })
  ]
});
```

## Troubleshooting

- Missing `tailwindcss`: install `tailwindcss@^4.0.0`.
- Missing `@import "tailwindcss"`: add it to your CSS entry or enable the virtual entry.

# Sencho frontend

The browser client for Sencho: a React 19 + TypeScript single-page app built with Vite. It talks to the Express API in `../backend` for stacks, nodes, GitOps, security, recovery and fleet operations. In production the backend serves the built assets from its `public` directory, which the container image fills from this directory's `dist/`.

## Run it

```sh
npm install
npm run dev       # Vite dev server on http://localhost:5173
```

Start the backend separately (`cd ../backend && npm run dev`) so the dev server can reach the API.

## Build and check

```sh
npm run build     # type-check the project references, then bundle with Vite
npm run lint      # ESLint
npm test          # Vitest in run mode (watch with npm run test:watch)
```

## Layout

- `src/components` — feature screens and shared UI, grouped by domain.
- `src/lib` — API clients, status models and other framework-free logic.
- `src/hooks`, `src/context` — shared React state and side effects.
- `src/__tests__` — cross-cutting tests; component tests sit beside their components.
- `public/` — static assets copied into the build unchanged.

Path aliases are configured in `vite.config.ts` and `tsconfig.app.json`; `@/` resolves to `src/`.

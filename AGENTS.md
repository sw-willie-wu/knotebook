# AGENTS.md

Notes for AI coding agents working in this repository. The rules are in [CONTRIBUTING.md](CONTRIBUTING.md) and the code layout is in [ARCHITECTURE.md](ARCHITECTURE.md); this file points into them rather than repeating them, so follow the links before relying on a summary here.

## Repository map

| Path | What it is |
|---|---|
| `apps/server` | `@knotebook/server`: Fastify server for the REST API, MCP, OAuth and the `/collab` WebSocket. Schema in `apps/server/src/db/schema.ts`, migrations in `apps/server/drizzle/`, unit tests in `apps/server/test/unit/`, integration tests in `apps/server/test/`. |
| `apps/web` | `@knotebook/web`: React app built with Vite, with the BlockNote editor. Interface strings are in `apps/web/src/i18n/`. |
| `apps/extractor` | The optional attachment text extractor: a Python service managed with uv, outside the pnpm workspace. Its checks are in [The attachment text extractor](CONTRIBUTING.md#the-attachment-text-extractor); its HTTP interface is in `docs/extractor-interface.md`. |
| `apps/exporter` | The optional document export sidecar (`.docx`, `-pdf`): a Python service managed with uv, outside the pnpm workspace. Its checks are in [The document exporter](CONTRIBUTING.md#the-document-exporter); its HTTP interface is in `docs/exporter-interface.md`. |
| `packages/shared` | `@knotebook/shared`: code both apps import from its built `dist/` (note schema, Markdown rules, DTOs). |
| `e2e` | `@knotebook/e2e`: Playwright tests in `e2e/tests/`, run against a Docker Compose stack. |
| `docs` | User, operator and contributor documentation; known limitations in `docs/known-limitations/`. |
| `scripts` | Bundle-size, doc-link and license checks, release scripts, and the WSL wrappers for integration and e2e tests. |

## Setup

```sh
pnpm install
pnpm build    # web tests and single-file vitest runs need packages/shared built first
```

Prerequisites (Node.js, pnpm through Corepack, Docker) are in [CONTRIBUTING.md](CONTRIBUTING.md#prerequisites).

## Verify a change

Run what your change touches. What each check covers, and what CI runs, is in [Checks before opening a pull request](CONTRIBUTING.md#checks-before-opening-a-pull-request).

```sh
pnpm build
node scripts/check-bundle-size.mjs                  # entry bundle cap; run after pnpm build
pnpm typecheck
pnpm lint                                           # no warnings allowed
node scripts/check-doc-links.mjs                    # same as pnpm check-doc-links
pnpm test:scripts
pnpm check-licenses                                 # when adding or upgrading a dependency
pnpm --filter @knotebook/shared test
pnpm --filter @knotebook/web test
pnpm --filter @knotebook/server test:unit
pnpm --filter @knotebook/server test:integration    # needs Docker
```

End-to-end tests need Docker:

```sh
pnpm --filter @knotebook/e2e stack:up
pnpm --filter @knotebook/e2e exec playwright test tests/<file>.spec.ts
pnpm --filter @knotebook/e2e stack:down
```

On Windows with Docker only inside WSL, use `bash scripts/test-integration.sh` and `bash scripts/test-e2e.sh` ([docs/e2e-local.md](docs/e2e-local.md)). To run one test file, see [Running one test file, or in watch mode](CONTRIBUTING.md#running-one-test-file-or-in-watch-mode).

## Rules most often missed

- **No design specs or plans in the repository.** Design discussion goes in the issue or the pull request description ([Where to start](CONTRIBUTING.md#where-to-start)).
- **Public references only** in code comments, commit messages and pull request descriptions: issue and pull request numbers are fine; personal details, internal document or item numbers, and links to private notes are not ([Code comments](CONTRIBUTING.md#code-comments)).
- **Comments say why, not what.** Most code needs none ([Code comments](CONTRIBUTING.md#code-comments)).
- **A new e2e spec file takes the next free number** in `e2e/tests/`; check `ls e2e/tests` ([Integration and end-to-end tests](CONTRIBUTING.md#integration-and-end-to-end-tests)).
- **No early returns or skips in e2e tests.** They run in CI; a test that returns early checks nothing (same section).
- **Load new UI lazily before touching the entry bundle cap** in `scripts/check-bundle-size.mjs`. Raise the cap only when the code can't be lazy, and give the reason in the pull request ([Checks before opening a pull request](CONTRIBUTING.md#checks-before-opening-a-pull-request)).
- **Update docs and known limitations in the same pull request** as the behaviour they describe ([CHANGELOG](CONTRIBUTING.md#changelog)).
- **The CHANGELOG entry goes under `## [Unreleased]`**, and is still there after a rebase onto a new release ([CHANGELOG](CONTRIBUTING.md#changelog)).
- **Interface strings go in both English and Traditional Chinese**; text an agent reads is in English ([Text that users or agents read](CONTRIBUTING.md#text-that-users-or-agents-read)).
- **A schema change comes with a generated migration** ([Database changes](CONTRIBUTING.md#database-changes)).

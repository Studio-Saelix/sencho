# Contributing to Sencho

Thank you for your interest in contributing to Sencho!

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/YOUR_USERNAME/sencho.git`
3. Create a branch: `git checkout -b feature/your-feature`
4. Install dependencies:
   ```bash
   cd backend && npm install
   cd ../frontend && npm install
   ```
5. Start the dev servers:
   ```bash
   cd backend && npm run dev    # Express + nodemon on :1852
   cd frontend && npm run dev   # Vite on :5173
   ```

## Project Layout

```
backend/
  src/
    routes/       # One router per feature group (stacks, nodes, fleet, ...)
    services/     # Business logic singletons (ComposeService, DockerController, ...)
    middleware/   # Auth, audit log, node context
    websocket/    # Upgrade handlers for log streaming, host console, proxy tunnels
frontend/
  src/
    components/   # Page-level and shared UI components
    context/      # Auth, node selection, and other React contexts
    hooks/        # Shared React hooks
    lib/          # apiFetch wrapper and other utilities
```

See the rest of this file for the most important contributor-facing standards (TypeScript, PR process, code style). Architecture and module layout deep-dives live in the project documentation at [docs.sencho.io](https://docs.sencho.io).

## Development

- **Backend:** Node.js + Express + TypeScript in `backend/`
- **Frontend:** React 19 + Vite + TypeScript in `frontend/`
- **Tests:** `cd backend && npm test` (Vitest) and `npm run test:e2e` (Playwright)
- **Lint:** `npm run lint` in both `backend/` and `frontend/`
- **UI check:** after changing the UI, run `npm run verify:ui` from the repo root. It uses the existing Playwright setup and needs the same running app the E2E suite needs: the backend (`cd backend && npm run build && PORT=1852 NODE_ENV=test JWT_SECRET=<any> COMPOSE_DIR=<empty dir> node dist/index.js`) and the frontend dev server (`cd frontend && npm run dev`). It signs in, opens the global search palette, asserts the palette is showing, and saves a screenshot to `e2e/artifacts/ui-verify.png` (git-ignored). It exits non-zero when the palette is not reached, and writes no screenshot in that case. An implementing worker attaches the screenshot from its own run to its report. QA still captures its own screenshots on the exact head under review; the worker's screenshot does not replace the QA report.
- **Type check:** Run `cd backend && npx tsc --noEmit` (and the frontend equivalent) before every commit. The CI build will reject type errors.

## TypeScript Standards

The project uses `strict: true`. Write code that compiles without `any` casts or `@ts-ignore`. If a library lacks types, import `@types/...` or use `unknown` with narrowing.

## Phone Hit Targets

On a phone (below the `md` breakpoint) every tappable control must have a hit area of at least 44 by 44 CSS pixels. Size a button, link or icon control with `hitTarget()` from `frontend/src/lib/hit-target.ts`: `grow` (the default) makes the control itself 44px on phones, and `extend` keeps the visible box and adds a centred invisible `::after` layer. Nothing changes at `md` and above.

`e2e/hit-target.spec.ts` measures the rendered boxes in a 390px browser (`npx playwright test e2e/hit-target.spec.ts`). A class string is not a measurement: the check unions each control's own box with its `::before` and `::after` boxes, resolves them against the containing block's padding box, and clips them to any ancestor that hides overflow. It fails when either side is under 44px. The same spec includes a fixture whose layer is sized against the border box and lands 2px short, so the check is proven to fail on it. Add a new phone screen to the spec when you build one.

Overlap rule: an extended hit area may overlap another control's extended hit area, but never another control's own visible box.

The ESLint warning on short size classes in the covered files is an early hint only.

## Contributing to Community

This public repository is the AGPLv3 **Community** product. Contributions here stay under AGPLv3 for the Community product. We will not take a Community contribution and move it behind a paid gate.

You will be required to sign our Contributor License Agreement (CLA) when you open your first Pull Request.

## Trademarks

Sencho and Studio Saelix names and logos are trademarks. AGPLv3 does not grant trademark rights. See [TRADEMARKS.md](TRADEMARKS.md).

## Pull Request Process

- All PRs target `main`
- Fill in the pull request template (summary, type of change, compatibility, testing performed).
- The CLA Assistant check must pass. First-time contributors are prompted to sign [CLA.md](CLA.md).
- Ensure CI passes before requesting review
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages, and make the PR title one too. Squash-merging uses the title as the commit subject, so a title that is not a conventional commit drops the change from the release notes entirely.
- For a dependency PR that clears a security advisory, use `security(deps):` or `fix(deps):` rather than the default `chore(deps):`. `chore` and `security` are both valid types, but only the latter two reach the changelog, and `chore(deps)` on an advisory means operators never learn the release carries the fix.
- Update documentation if your change affects user-facing behavior
- Add tests for new functionality
- Keep PRs focused: one feature or fix per PR
- Do not include secrets, tokens, credentials, or real hostnames/IPs in the diff, commits, or PR description.
- Do not edit `CHANGELOG.md`, `.release-please-manifest.json`, or a package version directly. release-please owns all three. To correct or add context to an entry after the change is merged, add a `BEGIN_COMMIT_OVERRIDE` block to that PR's body and let the next release-please run regenerate the notes from it. An override is read like a commit, so it must not introduce a marker below either.
- Do not write `!` before the colon in a commit subject or the pull request title, a `BREAKING CHANGE:` or `BREAKING-CHANGE:` footer, or a `Release-As:` line unless the change is approved for a version transition.
- If your pull request depends on another one, say so in the body and merge it only after the dependency has merged.

## Versioning

Sencho is pre-1.0. `MAJOR.MINOR.PATCH` are numeric components, not decimals: after `0.99.x` the next minor is `0.100.0`, then `0.101.0`. A feature-driven minor and a patch are both ordinary releases; `1.0.0` is not automatic and needs a recorded founder decision.

| Change | Version |
|---|---|
| `feat:` (compatible and user-facing) | next minor, patch reset (`0.98.7` → `0.99.0`) |
| `fix:`, `perf:`, `security:`, `revert:`, compatible maintenance with no feature | next patch (`0.98.7` → `0.98.8`) |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:`, `style:` | no release on their own |
| `feat!:` or a `BREAKING CHANGE:` footer, approved by a maintainer | next minor while pre-1.0 (`0.98.7` → `0.99.0`), with compatibility and migration notes |
| `Release-As: X.Y.Z`, approved by a maintainer | that exact version |
| A major step, including `1.0.0` | recorded founder approval and the label; never automatic |

A mixed candidate takes the highest bump once: a feature anywhere in the candidate makes it the next minor, even when fixes and security changes are also present.

A maintainer approves a breaking change or an exact-version override by applying the `version-transition-approved` label to the pull request. Without that label, the pull request fails the `Version transition is approved` check and cannot merge. The release PR is checked the same way against the commits since the last release: a feature-led minor passes, a breaking change or an override needs the label, a downgrade is refused, and `1.0.0` needs recorded founder approval. After `1.0.0` ordinary semver resumes.

The operator-facing version of this policy is in the [upgrade guide](https://docs.sencho.io/operations/upgrade#version-policy).

Merging to `main` is the release decision: your change ships in the next release. Keep unfinished work on its branch. If it has to land early, it must be off by default, with no migration and no change to any common path.

An open, draft, or failing pull request never blocks a release. A release stops only for a confirmed severe problem that is already on `main`, and the remedy is to fix or revert it, not to hold the release.

If `main` is unsafe and a production fix cannot wait for the next release, cut a `release/0.98` branch from the latest tag at that moment, run release-please against that branch, and retire the branch once the fix is out. Nothing is automated for this path; it exists so the normal single-line flow does not have to be bent under pressure.

The Release PR opens with a plain-language Highlights block that a maintainer reviews and edits before merging. Edit the block in `CHANGELOG.md` on the release branch. Edits made only in the PR body are overwritten, because the body is rebuilt on every rewrite and the block in it is copied from `CHANGELOG.md`. release-please rewrites that PR every time `main` moves, and the release workflow puts the block back unchanged, in both places. A block written by the model carries an `<!-- highlights-reviewed: no -->` line under its `highlights-hash` line; delete that line once you have read the block. The hash line identifies the change list the block was written for. When new entries land after the review, the text is kept but the `Release highlights are current` check fails until you read the block against the new list and update the hash line to the value the check prints. If the version changed too, for example from `0.99.1` to `0.100.0`, the check says so. A Release PR with no block passes and ships without one.

Do not put a version number or a milestone name in code, documentation, or UI text. The version lives in `.release-please-manifest.json`, `CHANGELOG.md`, and the release notes.

## Reporting Bugs

Use the [bug report template](https://github.com/studio-saelix/sencho/issues/new?template=bug_report.yml). Include: deployment method, Sencho version, browser (for UI issues), steps to reproduce, and expected vs actual behavior.

## Code Style

- TypeScript with `strict: true`: no `any` casts or `@ts-ignore`
- ESLint 9 flat config for both backend and frontend
- Tailwind CSS + shadcn/ui for frontend styling
- Follow existing patterns in the codebase

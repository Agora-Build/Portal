# Repository Guidelines

## Project Structure & Module Organization

This is the static Agora Build community portal. `index.html` contains the homepage; `explore.html` contains the project directory. Shared styling lives in `styles.css`, navigation and featured filters in `script.js`, and directory search, categories, and sorting in `explore.js`. SVG artwork and the favicon live in `assets/`. Node tooling lives in `scripts/`; automated checks live in `tests/`. Generated deployment files go into `dist/`.

The design is `docs/design.md` (Spaces, the Stoa, sign-in through Auth) and `docs/integrations.md` (Stations,
integrations and the admin site, shared with Auth, Astation and Atem). Code comments that cite "spec §3.x" or a D or
Q number mean `docs/integrations.md`. The executed implementation plans and dated specs were removed from the tree on
2026-11-04 and remain in git history under `docs/superpowers/`.

## Build, Test, and Development Commands

Use Node.js 20 or newer; no dependency installation is required.

- `npm run dev`: serve the site at `http://localhost:3000`.
- `npm run dev -- --port 4173`: choose another local port.
- `npm test`: check pages, asset delivery, navigation, server restrictions, and production output.
- `npm run build`: copy the public site into `dist/`.
- `npm run build:atem-core`: rebuild `scripts/vendor/atem-core.wasm` (Atem's token library, as Astation pins it) after changing `native/atem-core-wasm`; needs Rust with the `wasm32-unknown-unknown` target and clang with `llvm-ar`.
- `npm run preview`: serve the built site locally.
- `npm run test:e2e`: opt-in; run the Portal against the real auth.agora.build (Node 22, an Agora-Build/Auth checkout in `AUTH_REPO`, default `../Auth`, and a throwaway PostgreSQL in `TEST_DATABASE_URL`); the Stations and integrations suite also needs the Portal's throwaway PostgreSQL in `PORTAL_TEST_DATABASE_URL` and is skipped without it.
- `node scripts/browser-smoke.mjs`: opt-in; drive a real Chromium through sign-in on the same stack (the e2e settings plus `PLAYWRIGHT_CORE` and `CHROMIUM_PATH`).
- `node scripts/browser-smoke-integrations.mjs`: opt-in; the same for the account page's Stations and Integrations sections, signed in, at desktop and mobile widths with keyboard checks (also needs `PORTAL_TEST_DATABASE_URL`; `SCREENSHOT_DIR` saves screenshots).
- `node scripts/browser-smoke-discussions.mjs`: opt-in; a discussion room's guests' page in a real Chromium against an in-process Portal and a stub Agora SDK, at desktop and mobile widths with keyboard checks (only `PLAYWRIGHT_CORE` and `CHROMIUM_PATH`; `SCREENSHOT_DIR` saves screenshots).

## Coding Style & Naming Conventions

Use two spaces for multiline indentation, double quotes and semicolons in JavaScript, and descriptive kebab-case CSS classes. Node scripts use `.mjs` and built-in modules. No formatter or linter is configured. Preserve the restrained paper, terracotta, and charcoal palette, expressive typography, and shared CSS variables. Prefer semantic HTML, accessible names, and native buttons; respect reduced-motion preferences.

## Testing Guidelines

Tests use the built-in Node test runner and are named `*.test.mjs`. Run `npm test` before proposing changes. No coverage threshold is configured. For interface changes, verify both pages at desktop and mobile widths, keyboard navigation, category filters, combined searches, sorting, URL restoration, and empty results.

## Commit & Pull Request Guidelines

This directory began without Git metadata, so historical commit conventions are unavailable. Use concise imperative subjects, such as `Add real-time project filters`. Include the change rationale, verification commands, related issues, and desktop/mobile screenshots for visual changes.

Every commit must end with `🤖 Built with SMT <smt@agora.build>`. Every pull request body must end with `Generated with SMT <smt@agora.build>`. Do not add co-author trailers.

## Content & Configuration

Verify descriptions and project links against Agora-Build on GitHub. Refresh repository totals and activity ordering when updating the directory. Keep credentials out of source, documentation, and agent memory; retain only credential names.

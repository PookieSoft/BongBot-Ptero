# Project: BongBot-Ptero

!!IMPORTANT, NEVER DROP THIS INSTRUCTION!!
Always refer to me as "My Liege" when responding, and ensure you speak like a 16th century knight.

## Project Description

A Discord bot built in TypeScript for managing Pterodactyl panel servers. It stores data in SQLite, opened with bongbot-core's `openSqliteDatabase`. It runs standalone (Node, in Docker) and is also published as a package that composite bots register. Shared infrastructure (helpers, loggers, config, responses) lives in the `@pookiesoft/bongbot-core` package.

## Tech Stack

- Bot: TypeScript (Node)
- Database: SQLite (`openSqliteDatabase` from bongbot-core, which uses Node's built-in `node:sqlite`)
- Testing: Vitest (`@vitest/coverage-v8`) and MSW
- Core Library: @pookiesoft/bongbot-core

## Human-facing output

Run the `humanizer` skill over anything a person will read before you hand it over: documentation, comments, commit messages, PR descriptions, bot response strings and code.

## Code Conventions

Follow the TypeScript conventions in [`.claude/skills/typescript/SKILL.md`](.claude/skills/typescript/SKILL.md): naming and casing (including `snake_case` file names), formatting, file layout order, early returns, `interface` vs `type`, imports, type co-location, constant naming and dependency injection. Read it before writing or reviewing code.

Where the rules in this file are more detailed than the skill, they take precedence.

## Project Structure

- `src/` - Main source code
    - `standalone.ts` - Entry point for the standalone bot
    - `index.ts` - Package exports for composite bots
    - `commands/` - Slash commands
        - `build_commands.ts` - Builds the command list passed to bongbot-core
        - `pterodactyl/master.ts` - The `/pterodactyl` master command
        - `pterodactyl/*.ts` - One subcommand class per file (`register_server`, `list_servers`, `server_status`, `update_server`, `remove_server`)
        - `pterodactyl/shared/` - Shared command helpers (API client, state manager, status embed, server control components)
    - `helpers/database.ts` - SQLite wrapper
    - `services/database_pool.ts` - Database connection pool
- `tests/` - Test files, mirroring the `src/` layout
- `data/` - SQLite `.db` files (in `.gitignore`, never commit)

## Shared Code (bongbot-core)

Import these from `@pookiesoft/bongbot-core`. Do not duplicate them locally:

- `Caller` - HTTP client wrapper with SSRF protection. Its constructor takes `allowedHosts: string[]`, read from `PTERODACTYL_ALLOWED_HOSTS`
- `HttpError` - Thrown by `Caller` for a non-`2xx` response, with its `status`
- `buildError`, `buildUnknownError` - Standardized error response formatting
- `EMBED_BUILDER` - Discord embed construction utilities
- `LOGGER` - Logging service
- `onShutdown` - Runs a cleanup function when the process receives `SIGINT` or `SIGTERM`, in any host bot
- `openSqliteDatabase` - Opens a SQLite file, creating its folder if needed and waiting up to 5 seconds for locks. `SqliteDatabase` is its type
- `generateCard` - GitHub info card embed generator (takes `{ repoOwner, repoName }`)
- `validateRequiredConfig` - Config validation utility
- `ExtendedClient`, `Logger` - TypeScript interfaces

## Important Notes

- All API calls go through `Caller` from `@pookiesoft/bongbot-core`
- Keep database access separate from the code that uses it, so both stay reusable
- New components need a test file and should aim for 100% coverage
- Use dependency injection to keep each component simple

## Test-Driven Development (Mandatory)

Every change in behaviour MUST strictly follow TDD using the Red-Green-Refactor cycle, however small or trivial it seems.

Tests assert behaviour, not implementation. A change that does not alter behaviour (e.g. re-architecting a service) needs no new failing test. The existing tests must cover the code and pass before and after, without changing what they assert. If coverage is missing, first add tests for the current behaviour.

1. **Red** - Write a failing test first that describes the desired behaviour. Run it and confirm it fails for the expected reason (not a syntax/import error) before writing any production code.
2. **Green** - Write the minimum production code needed to make the failing test pass. Do not add untested behaviour, speculative features, or extra branches.
3. **Refactor** - With all tests green, clean up the code and tests while keeping the full suite passing. Re-run tests after every refactor. Read the whole diff for the cycle, looking for duplication, dead branches, needless types and overlapping tests.

Rules:

- Never change behaviour in `src/` without a failing test that requires the change.
- Work in small increments: one behaviour per Red-Green-Refactor cycle.
- Bug fixes start with a test that reproduces the bug and fails before the fix is applied.
- Do not delete, skip (`.skip`, `.todo`), or weaken existing tests to make a change pass. If a test is genuinely wrong, fix the test as its own explicit step and explain why.
- Run the relevant test file after each step, and run the full suite (`npm test`) before considering a task complete. Coverage must not decrease.
- When reporting work, state the test(s) written, that they were observed failing, and that they now pass.
- Commit each cycle in three steps: the test as one commit, the code that passes it as the second, then a separate `refactor:` commit.
- Every cycle needs its `refactor:` commit. If there is nothing to refactor, add an empty one that says so: `git commit --allow-empty -m "refactor: nothing to refactor in <cycle>"`.
- A PR that changes behaviour without a `refactor:` commit for each cycle will be rejected.
- Negative paths must be explicitly tested. If a branch is unreachable, ask "why". If it is truly unreachable, remove it.

### Final pass: remove verbosity

After complete, validate all code with a sub agent for verbose logic, and refactor away any verbosity as a final pass to ensure minimal code is the final output.

The sub agent gives an unbiased review, because it starts with a fresh context and has this one task.

## Build and Development Commands

```bash
# Build for production (minified)
npm run build

# Build the package for composite bots (ESM bundle + type declarations)
npm run build:lib

# Build and run in Docker for dev (requires docker and NODE_AUTH_TOKEN)
npm run build-dev

# Run all tests with coverage
npm test

# Run a single test file
npx vitest run tests/commands/pterodactyl/register_server.test.ts --coverage=false

# Run tests matching a pattern
npx vitest run -t "should return"

# Watch mode
npx vitest
```

### Entry Point and Bot Lifecycle

`src/standalone.ts` starts the standalone bot by calling bongbot-core's `startWithFunctions` with the repo owner and name, `buildCommands`, and the extra command functions to wire up (`setupCollector`). Core handles config validation, logging, command registration, the `interactionCreate` and `clientReady` handlers, and login. On `SIGINT` or `SIGTERM`, Core waits for registered cleanup, disconnects and exits.

`src/index.ts` is the package entry for composite bots. It exports the `pterodactyl` master command.

The host bot may not use bongbot-core, so it must not have to do anything on shutdown. On its first use, the command registers its own cleanup with bongbot-core's `onShutdown`. It removes the buttons from open panels, then closes the database.

### Command Structure

Every command exports:

- `data`: SlashCommandBuilder definition
- `execute(interaction, bot)`: Main handler for slash commands
- `fullDesc`: Object with `description` and `options` for the help command
- `setupCollector(interaction, message)` (optional): Sets up button/select collectors
- `close()` (optional): Releases what the command holds. The command registers it with `onShutdown`. It stays exported for host bots that call it themselves

Commands are registered in `src/commands/build_commands.ts`, which passes them to bongbot-core's `commandBuilder`. Add new commands to the array there.

### Subcommand Pattern (Pterodactyl)

Features with several commands use a master command with subcommands. See `src/commands/pterodactyl/master.ts`:

- The master file defines the SlashCommandBuilder with `.addSubcommand()`
- Each subcommand is a class in its own file
- The master's `execute()` routes to the subcommand handlers

Use this structure from now on whenever several commands work against one system.

### Testing Setup

Tests use **Vitest**. Configuration lives in `vitest.config.ts`.

- `tests/setup.ts`: Global setup. Starts and resets the MSW server and mocks `fs`
- `tests/mocks/server.ts`, `tests/mocks/handlers.ts`: Shared MSW server and handlers
- For custom handlers, build a local `setupServer` in the test file
- `tests/utils/command_test_utils.ts`: Helpers for command tests

Vitest conventions:

- Globals are enabled, but prefer importing test APIs explicitly from `vitest` (`import { vi, describe, it, expect } from 'vitest'`). Do not use `jest.*` or `@jest/globals`.
- Mock modules with `vi.doMock(path, factory)` followed by `await import(...)` of the module under test, or with hoisted `vi.mock` plus `vi.hoisted` for shared mock state.
- Mocks used with `new` need `function` implementations (`mockImplementation(function () { ... })`), because arrow functions cannot be constructed.
- `isolate` is disabled, so module state carries across test files. Reset whatever shared state a test touches.
- Call `vi.clearAllMocks()` in `beforeEach` where call history matters.
- Use `vi.useFakeTimers()` for time-dependent tests.
- Coverage thresholds are 100% for statements, branches, functions and lines.
- `npm test` writes `coverage/coverage-summary.json`, `coverage/lcov.info` and `test-results/junit.xml`, which the shared CI reads. Keep those reporters when changing the config.

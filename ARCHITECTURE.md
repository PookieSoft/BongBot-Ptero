# BongBot-Ptero Architecture

## 1. Architectural Overview

### 1.1 Project Structure

BongBot-Ptero is a Discord.js-based bot built with TypeScript that provides Pterodactyl server management capabilities. The architecture follows a layered approach with clear separation of concerns:

```
/src
├── index.ts                          (Entry point & Bot lifecycle)
├── commands/
│   ├── buildCommands.ts              (Command registry builder)
│   └── pterodactyl/
│       ├── master.ts                 (Master command with subcommand routing)
│       ├── register_server.ts        (Subcommand: register new server)
│       ├── list_servers.ts           (Subcommand: list servers)
│       ├── server_status.ts          (Subcommand: view/manage server status)
│       ├── update_server.ts          (Subcommand: update configuration)
│       ├── remove_server.ts          (Subcommand: remove server)
│       └── shared/
│           ├── pterodactylApi.ts     (API wrapper functions)
│           ├── serverStatusEmbed.ts  (Embed building utilities)
│           ├── serverControlComponents.ts (Discord UI components)
│           └── component_id.ts       (Button and menu ID parsing)
├── helpers/
│   └── database.ts                   (SQLite database wrapper)
└── services/
    └── databasePool.ts               (Singleton connection pool manager)
```

### 1.2 Architectural Layers

#### Presentation Layer (Commands)

- **Master Command** (`master.ts`): Acts as a router for subcommands
    - Instantiates subcommand handlers with dependency injection
    - Centralizes allowed hosts configuration
    - Provides `setupCollector` for interactive components

- **Subcommand Handlers** (register_server, list_servers, etc.): Implement command-specific logic
    - Each is a class with an `execute(interaction, bot)` method
    - Receives injected dependencies (Database, Caller)
    - Returns standardized response objects for Discord

#### Business Logic Layer (API & Components)

- **PterodactylApi** (`pterodactylApi.ts`): HTTP client wrapper around Caller
    - `fetchServers()`: Retrieve all servers from a Pterodactyl panel
    - `fetchServerResources()`: Get resource usage data for a server, or the reason it could not be read
    - `sendServerCommand()`: Execute power commands (start/stop/restart)
    - `fetchPermissions()`: List what the user may do on a server

- **ServerSocket** (`server_socket.ts`): Reads a server's state and resource usage over Pterodactyl's websocket

- **UI Component Builders** (serverStatusEmbed.ts, serverControlComponents.ts):
    - Pure functions that construct Discord embeds and interactive components
    - Format resource data for human-readable display
    - Build dynamic button/select menus based on server state

#### Data Access Layer (Database)

- **Database** (`database.ts`): SQLite wrapper
    - Opens the file with `openSqliteDatabase` from bongbot-core, which creates the `data/` folder if it is missing and waits up to 5 seconds for a locked database
    - Runs database operations synchronously
    - Methods: addServer, deleteServer, updateServer, getServerById, getServerByName, getServersByUserId
    - Encrypts API keys using AES-256-GCM with random IV and auth tag
    - Parameterized SQL statements

- **DatabasePool** (`databasePool.ts`): Singleton connection pool
    - Lazily creates and caches Database instances per dbFileName
    - Manages lifecycle with `closeAll()` method
    - Respects `SERVER_DATABASE` env var for test/prod separation

#### Infrastructure Layer (Bot Lifecycle)

- **Index.ts** (Entry point):
    - Initializes Discord client with Guilds and MessageContent intents
    - Validates environment variables early (fail-fast pattern)
    - Registers commands via `buildCommands()`
    - Handles `interactionCreate` event for slash command routing
    - Handles `clientReady` event for post-deployment messaging
    - Manages message cleanup and deployment card generation

### 1.3 External Dependencies (bongbot-core)

- `Caller`: HTTP client with SSRF protection and allowedHosts configuration
- `HttpError`: Thrown by `Caller` for a non-`2xx` response, with its `status`
- `LOGGER`: Logging service with DefaultLogger and FileLogger
- `buildError`, `buildUnknownError`: Standardized error response formatting
- `EMBED_BUILDER`: Discord embed utilities
- `generateCard`: GitHub info card generator for deployment messages
- `validateRequiredConfig`: Config validation utility
- `ExtendedClient`, `Logger`: TypeScript interfaces

---

## 2. Command Execution Flow

### 2.1 Slash Command Lifecycle

1. **User Interaction**: User types `/pterodactyl <subcommand>`
2. **Index Handler** (`interactionCreate` event):
    - Validates interaction is a command
    - Defers reply with loading flag
    - Retrieves command from `bot.commands` Collection
3. **Master Command Execute**:
    - Extracts subcommand name
    - Instantiates Caller with allowed hosts
    - Gets database connection from DatabasePool singleton
    - Routes to appropriate subcommand handler
4. **Subcommand Handler**:
    - Extracts interaction options
    - Validates input and calls domain logic (API calls, DB operations)
    - Returns response object with embeds/components/content
5. **Component Setup** (optional):
    - If handler has `setupCollector()`, creates message component collector
    - Handles button/select menu interactions for 10 minutes
6. **Response Return**:
    - Index handler follows up with the response
    - Collector listens for interactive component interactions

---

## 3. Identified Architectural Smells

### 3.1 Collector Logic Lacks Type Safety

**Location**: `server_status.ts`, `index.ts`

**Issue**: `setupCollector` is detected at runtime via `typeof (command as any).setupCollector === 'function'` with no TypeScript interface enforcing the contract.

**Consequences**:

- No compile-time guarantee that collectors follow the same signature

**Severity**: High

---

### 3.2 Mixed Concerns in ServerStatus

**Location**: `server_status.ts`

**Issue**: `ServerStatus` handles three distinct responsibilities:

1. Business logic: validate user servers, fetch data, send commands
2. State polling: poll API until state changes
3. UI updates: edit Discord messages with new embeds/components

**Consequences**:

- Difficult to unit test state polling independently from Discord interactions
- Hard to reuse polling logic in other commands
- Violates Single Responsibility Principle

**Severity**: High

---

### 3.3 Synchronous Database Operations in Async Context

**Location**: `database.ts`

**Issue**: The connection from bongbot-core's `openSqliteDatabase` is synchronous, so it blocks the event loop during DB operations, including up to 5 seconds of waiting for a lock.

**Consequences**: Acceptable for small datasets, but limits scalability under load.

**Severity**: Low

---

## 4. Proposed Improvements

### 4.1 Type-Safe Collector Interface (Priority: High, Effort: Low)

Define a `CommandWithCollector` interface so `setupCollector` is enforced by the type system rather than detected at runtime. See TECHNICAL_DEBT.md §1.1 for implementation.

### 4.2 Extract State Polling to PollService (Priority: High, Effort: Medium)

```typescript
class PollService {
    async pollUntilCondition(
        condition: () => Promise<boolean>,
        options: { maxAttempts?: number; intervalMs?: number } = {}
    ): Promise<void> { ... }
}
```

### 4.3 Custom ID Builder (Priority: Low, Effort: Low)

`parseComponentInteraction` in `shared/component_id.ts` reads and validates the IDs (see §6.1), but `server_control_components.ts` still builds them with template strings. A builder next to the parser would keep the format in one file.

---

## 5. Testing Architecture

- **Framework**: Vitest with native ESM and TypeScript support
- **HTTP Mocking**: MSW (Mock Service Worker)
- **Database**: `tests/helpers/database.test.ts` runs against a real temporary SQLite file; command tests mock the `Database` class
- **Test Structure**:
    - `tests/setup.ts`: Global MSW lifecycle
    - `tests/mocks/`: Handlers and server definitions
    - `tests/commands/`: Command-specific tests
    - `tests/helpers/`: Helper unit tests
    - `tests/services/`: Service unit tests

---

## 6. Design Decisions

### 6.1 Validating Manage Panel Controls (#75)

Buttons carry `server_control:<dbServerId>:<identifier>:<action>`. Menu options carry the same value without the prefix. `parseComponentInteraction` checks it before any database lookup or panel request.

- **Allowed actions**: one server accepts `start`, `stop` and `restart`. The identifier `all` accepts only `stop`, because "Stop All Servers" is the only bulk button. A new bulk button also needs its action allowed in `parseComponentInteraction`.
- **Malformed values**: the user gets a private message telling them to run `/pterodactyl manage` again, and the value is logged. The panel's controls stay enabled, so the other controls still work.
- **Ownership**: the registration must belong to the user who clicked. If it belongs to someone else, the reply is the same as for a missing one. Discord only returns IDs that the bot put on the message, so this is an extra safeguard with no known exploit behind it.

### 6.2 Reporting Why a Server Cannot Be Read (#74)

`fetchServerResources` never throws. It returns the resources, or a `RequestFailure` with the reason. A rate limited one also says how long to wait.

| Reason             | Cause                                                               | While watching an action   |
| ------------------ | ------------------------------------------------------------------- | -------------------------- |
| `unauthorized`     | The panel answered 401 or 403                                       | Stops watching             |
| `not_found`        | The panel answered 404                                              | Stops watching             |
| `address_rejected` | The SSRF check refused the address, or its hostname did not resolve | Retries                    |
| `network`          | The connection failed                                               | Retries                    |
| `rate_limited`     | The panel answered 429                                              | Waits, then retries (§6.3) |
| `unknown`          | Any other status, an empty response or an unreadable body           | Retries                    |

- **Status from Core**: the HTTP status comes from bongbot-core's `HttpError` (1.12.0 and later), so Ptero does not parse error messages.
- **Panel text**: each reason has one fixed line under "Status: unknown". The original error is dropped because it can hold the panel's response.
- **Stopping early**: a refused key or a missing server ends the watch, since another read half a second later is unlikely to differ. The cost is that a brief false 401, 403 or 404 also ends it. When several servers are watched, the others continue until they finish.
- **Retries**: every other failure is retried until the 60 second limit.

### 6.3 Staying Within the Panel's Rate Limit (#73)

Pterodactyl 1.12.0 allows 128 client API requests a minute by default. The limit is counted per panel user, so the bot shares it with that user's other API clients.

- **Watching**: the bot reads one server every 0.5 seconds, taking the unfinished ones in turn, and shows each change as it arrives. This uses up to 120 requests a minute however many servers are watched. The cost is that each server is read less often as the number grows: every 5 seconds with ten.
- **Everything else**: bulk commands, and the reads that open the panel or take the baseline, are sent at most five at a time.
- **Limited reads**: a 429 pauses the whole watch for as long as `Retry-After` says, or 5 seconds if it does not say. The wait never passes the 60 second limit.
- **Limited commands**: the panel did not run the command, so it is safe to send again. The bot waits and sends it once more if the wait is 15 seconds or less. Otherwise it reports the server as failed and says how long to wait. If every command was limited, it shows its last readings instead of refreshing, which would send more requests.
- **Not a full guarantee**: opening the panel, the baseline and the commands also count, so a bulk action on many servers can still reach the limit.

These rules now cover servers whose websocket is unavailable. Section 6.6 describes how the others are followed.

### 6.4 Decrypting API Keys Only When Needed (#71)

`getServersByUserId` and `getServerByName` return registrations without their API keys. `getServerById` returns one registration with its key decrypted. Listing servers decrypts nothing, and opening the manage panel decrypts only the chosen server's key. Updating a panel decrypts the stored key only if the user gives no new one, so a key that cannot be decrypted can be replaced (#123).

The reason is reliability. A key that cannot be decrypted used to break the list and manage commands for all of the user's servers. Now it affects only the server it belongs to.

Speed was not a real problem. Median time for the database reads, on a development Mac:

| Registered servers | All keys decrypted | List  | Open the manage panel |
| ------------------ | ------------------ | ----- | --------------------- |
| 1                  | 11 µs              | 8 µs  | 17 µs                 |
| 5                  | 20 µs              | 9 µs  | 18 µs                 |
| 25                 | 59 µs              | 13 µs | 22 µs                 |
| 100                | 204 µs             | 28 µs | 37 µs                 |

Each key takes about 2 µs to decrypt, so caching keys or decrypting them asynchronously is not worth the extra code.

### 6.5 Shutting Down (#76)

The host bot owns shutdown. A host is the program that starts the bot: `standalone.ts` here, or a composite bot such as BongBot. The `pterodactyl` command has a `close()` method for the host to call.

- **What `close()` does**: stops every open manage panel, removes its buttons and then closes the database. Calling it again is safe.
- **Order**: call it before disconnecting, so the bot finishes its work while it is still online.
- **Removing buttons**: panels are ephemeral, so they are edited through the interaction that opened them. Discord answers "Unknown Message" to a normal message edit.
- **Signals**: only `standalone.ts` listens for `SIGINT` and `SIGTERM`. The package never does, so it cannot compete with its host's handlers.
- **Failures**: if a step fails, the standalone bot logs the error, continues with the next step and exits.
- **No time limit**: `close()` waits for Discord to accept the message edits. Docker ends the process after 10 seconds by default if that takes too long.

BongBot and BongBot-AI already close the chat command this way. The alternative was for bongbot-core to handle shutdown for every bot, but bots with their own handlers would need changing too. [BongBot-Core #142](https://github.com/PookieSoft/BongBot-Core/issues/142) keeps that option open.

### 6.6 Following Servers Over Websockets (#114)

After a start, stop or restart, the bot opens one websocket for each commanded server and shows what it reports. The panel's own web page works the same way. Sockets stay open only for the action: they close when it completes, after 60 seconds, or when the panel closes.

- **Fallback**: the bot polls, as in 6.3, any server whose websocket is not reporting. That covers the time before it connects, a refused or failed connection, and a socket that drops. No setting or separate mode is needed.
- **Known gap**: a socket that has reported and then goes silent without closing is not polled. The panel keeps its last reading until the 60 seconds end.
- **Late polls**: the panel repeats a polled reading for up to 20 seconds. If a websocket starts reporting while a poll is under way, the bot ignores the poll's answer.
- **Limited polls**: a 429 pauses polling only. Websocket updates still appear.
- **Hanging polls**: updates wait for each status read, so a read gives up after 10 seconds, counts as failed and is tried again.
- **Discord edits**: the bot checks for changes every 0.5 seconds and shows them in one edit, however many servers changed.
- **Requests**: each socket needs a token from the panel, requested five at a time. Pterodactyl 1.12.0 allows five tokens a minute for each server, shared by all of its users. Going over that means polling.
- **Origin**: a server's node accepts connections only from its panel's address, so the bot sends the registered panel URL as `Origin`. If that differs from the address set in Wings, the node refuses and the bot polls.

**Where the client lives.** `Caller.openWebSocket` in bongbot-core opens the connection, so all outgoing connections are checked in one place. This repo handles only Pterodactyl's messages.

**Which hosts are trusted.** The panel chooses the socket's address, usually a different host. The panel must pass the `PTERODACTYL_ALLOWED_HOSTS` check, but its nodes do not need to be listed. The socket must use `wss` and a public address. This needs no extra configuration. The risk is that a compromised panel could make the bot connect to any public host. Nodes without TLS or on private addresses are polled.

**Permissions.** Registering a panel checks every server the user does not own for `websocket.connect` and the three `control` permissions that the buttons use. Missing ones are listed in the reply, and the panel is registered anyway because the rest still works. A server that cannot be checked is left out. Permissions changed later are not checked again.

---

## 7. Summary

### Strengths

1. Clear layering: Presentation → Business Logic → Data Access
2. Dependency injection: subcommands receive dependencies rather than creating them
3. Consistent use of `buildError()` for user-facing error responses
4. Proper AES-256-GCM encryption for stored API keys
5. SSRF protection via `Caller` from bongbot-core
6. Commands grouped by feature with shared components extracted

### Improvements by Priority

| Priority | Improvement                               | Category               |
| -------- | ----------------------------------------- | ---------------------- |
| High     | Type-safe collector interface             | Type Safety            |
| High     | Extract polling to PollService            | Separation of Concerns |
| Low      | Typed Pterodactyl API response interfaces | Code Organisation      |
| Low      | Async database layer                      | Performance            |
| Low      | Custom ID builder                         | Type Safety            |

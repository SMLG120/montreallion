# API

Route handlers under `src/app/api/`. All JSON. All server-side: answer lists are never sent before a question is answered, and no secret ever appears in a response.

**Common behaviour**

- **Player identity:** an httpOnly, SameSite=Lax cookie holding a random UUID, created on the first game. Routes marked *player* answer 403 `forbidden` without it.
- **Rate limits:** per hashed client IP, per route, in fixed 1-minute windows; shared across instances through Postgres. Over the limit returns **429** `rate_limited`.
- **Errors:** `{ "error": "<code>" }` with
  - 400 `bad_request` (input fails the schema);
  - 403 `forbidden`;
  - 404 `not_found`;
  - 409 or 422 for game-state or name-check errors;
  - 503 `unavailable` (a required service, like the database or auth, isn't configured).
- **Bodies** are validated with zod, and unknown fields are ignored.

## Game

| Method and path | Limit/min | Body | Returns |
|---|---|---|---|
| `POST /api/game` | 20 | `{ mode: "daily" \| "unlimited", category?, difficulty?: "easy" \| "medium" \| "hard" }` | `{ sessionId, mode, dateKey, total, index, finished }`. Daily resumes today's session. Unlimited picks fresh questions ([`question-selection.md`](question-selection.md)). Sets the player cookie. |
| `GET /api/game?mode=daily` or `?session={id}` | 60 | — | The caller's existing ride, read-only: it never creates a session or starts a clock. |
| `POST /api/game/{id}/next` | 120 | — | *player.* Serves the current question (prompt, category, timer deadline) or `null` when finished. Starts the 25 s timer. |
| `POST /api/game/{id}/check` | 120 | `{ index, answer }` | *player.* Pre-check before confirming: `{ status: "match" \| "possible" \| "vague" \| "none", candidates, checksLeft, confirmBy, serverNow }`. At most 3 checks per question. Stages 1–4 of [`answer-validation.md`](answer-validation.md). |
| `POST /api/game/{id}/answer` | 60 | `{ index, answer, choice? }` | *player.* Final answer: `{ status: "correct" \| "incorrect" \| "expired", score, tier, share, basis, matchedBy, reveal, runningScore, finished }`, or `{ status: "retry" }`. Scored on the server. |
| `GET /api/game/{id}` | 60 | — | A finished session's results (shareable; nothing before it finishes). |
| `GET /api/game/{id}/map` | 60 | — | Map points of a finished session's answers. |
| `GET /api/leaderboard?date=YYYY-MM-DD` | 60 | — | Finished daily rides, ranked (default today). Never exposes player ids. |
| `POST /api/appeals` | 10 | `{ sessionId, position, note? }` | *player.* "My rejected answer is valid." Reviewed by an editor; scores aren't changed retroactively. |

## Party (multiplayer rooms)

| Method and path | Limit/min | Body | Returns |
|---|---|---|---|
| `POST /api/party` | 6 | `{ name, rounds, category? }` | 201 `{ code }`; the caller becomes the host. |
| `GET /api/party/{code}` | 240 | — | Room state (polled about once a second). |
| `POST /api/party/{code}` | — | `{ action: "join", name }` \| `{ action: "start" }` \| `{ action: "answer", round, answer }` \| `{ action: "next" }` | Updated room state. Errors: 403 `not_member` / `not_host`, 409 `started` / `full` / `name_taken`. |

## Player and accounts

| Method and path | Limit/min | Body | Returns |
|---|---|---|---|
| `GET /api/player` / `PUT /api/player` | — / 10 | `{ displayName: string \| null }` | Anonymous display name; names are checked (422 with a reason). |
| `POST /api/auth/login` | 5 | `{ email }` | Sends a 6-digit sign-in code through Neon Auth. 502 `send_failed` if delivery fails. |
| `POST /api/auth/verify` | 10 | `{ email, code, … }` | Signs in and links the anonymous player; returns `{ me }`. 400 `bad_code`. |
| `POST /api/auth/logout` | — | — | Signs out. |
| `GET /api/me` / `PUT /api/me` | 60 / 20 | `{ displayName?, appearance? }` | `{ configured, me }`: the account profile (owner only). Locked cosmetics are refused. |
| `GET /api/auth/dev-code` | — | — | Local and e2e only (`AUTH_DEV_BACKEND`); 404 everywhere else. |

## Operations

| Method and path | Returns |
|---|---|
| `GET /api/health` | `{ ok, store, db, approvedQuestions, today, commit, problems }`. 503 when not ok. `problems` names misconfigured settings, never their values. Used by `health-watch.yml` and `post-deploy-smoke.yml`. |

## Admin

The admin console (`/admin/*`) uses server actions, not public API routes. Every page and action calls `requireAdmin()` on the server: a signed session cookie from `ADMIN_TOKEN` sign-in, with no access when the token isn't configured. Its features are described in [`admin-console.md`](admin-console.md).

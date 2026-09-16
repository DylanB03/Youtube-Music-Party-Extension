# TogetherTune project instructions

These instructions apply throughout this repository. Run commands from the
repository root unless stated otherwise.

## Project map and sources of truth

- `apps/extension`: WXT Chrome Manifest V3 extension. The side panel sends
  requests to the background controller, which coordinates the room WebSocket
  client and YouTube Music content-script/page-player adapters.
- `apps/backend`: Cloudflare Worker HTTP API and the `PartyRoom` Durable Object.
  Rooms own the canonical playback timeline, queue, permissions, preparation
  barrier, and participant lifecycle.
- `packages/shared`: shared protocol, runtime validators, and sync calculations.
  Changes here must be checked against both clients and the deployed server.
- `apps/extension/.env.production`: backend origin compiled into production
  extension code and manifest permissions. Do not assume a local `.env` points
  to the same backend.
- `apps/backend/wrangler.jsonc`: production Worker, bindings, and migrations.
  The Worker is `youtube-music-party-backend`; the current production origin is
  `https://youtube-music-party-backend.dylanbutz.workers.dev`. Recheck the config
  before using these identifiers. Invite mappings use KV; request limiting uses
  native rate-limit bindings, not a `RATE_LIMITS` KV namespace.
- `CHANGELOG.md`, relevant `git log`/`git show` history, package manifests, and
  `.github/workflows/`: inspect these before diagnosing regressions or shipping.
  Check implementation/configuration when prose documentation disagrees.

## Working agreements

- Reproduce or establish a concrete failure path before changing behavior.
  Distinguish confirmed defects, controlled simulations, and hypotheses about
  a user's actual session. Do not invent issues or blame external YouTube changes
  without evidence.
- Add a regression test for the observed failure, including negative and timing
  cases. A successful mock or a loaded song is not proof of real playback.
- Preserve unrelated edits, store artwork, screenshots, and dashboard listing
  changes. Do not create audit reports or fix-summary documents unless requested;
  use `CHANGELOG.md` for release notes. This requested instruction file is allowed.
- Never print, commit, or paste account tokens, participant tokens, connection
  tickets, or credential files. Use existing authenticated tooling.

## Mandatory gate before every push

Apply this to every branch and tag push, including documentation-only pushes.
Do not treat a passing local suite, GitHub push, or healthy HTTP endpoint as
proof that the intended backend code is deployed.

1. Inspect the branch, diff, target remote, and candidate commit. Identify whether
   backend code, shared protocol, bindings, migrations, or client expectations
   require a backend deployment. Documentation-only changes do not require one.
2. Read the production extension origin and Worker configuration. Verify access
   to the correct Cloudflare account and inspect the active deployment with the
   repository-installed Wrangler:

   ```sh
   node_modules/.bin/wrangler whoami
   node_modules/.bin/wrangler deployments list --config apps/backend/wrangler.jsonc --json
   ```

   Inspect the active version with `wrangler versions view <VERSION_ID>` and the
   same config. Check deployment time, traffic allocation, version annotations,
   runtime settings, and bindings. Relate deployed code to the candidate's
   backend/shared changes; a matching package version alone is insufficient.
   If the deployed commit cannot be established, report that uncertainty.
3. Make a bounded HTTP request to the configured live backend's `/health` and
   verify HTTP 200 with `{ "ok": true }`. This establishes reachability only,
   not protocol compatibility or playback correctness.
4. For runtime, protocol, dependency, or configuration changes, run type checks,
   unit tests, the browser suite, backend build, and production package checks:

   ```sh
   npm run check
   npm test
   npm run test:browser
   npm run build:backend
   npm run release:extension
   npm run verify:extension
   npm run audit:production
   ```

   `test:browser` uses an isolated LOCAL backend on port 8797 and rebuilds the
   extension for that origin. Rebuild the production package afterward; never
   ship the browser-test build. Documentation-only changes may skip application
   tests, but not the live deployment/health checks above.
5. For runtime changes, verify the candidate's relevant client/protocol behavior
   against the LIVE backend using the smoke procedure below. Tests that start
   local Wrangler do not satisfy this requirement. Exercise changed behavior,
   not just an unchanged health route.
6. If access, deployment compatibility, or a required check fails, stop before
   pushing, explain the specific blocker, and obtain an explicit user override
   before bypassing the gate. Do not silently skip checks or present unverified
   changes as ready. A docs-only push must still report any discovered server
   mismatch; it need not redeploy unchanged application code.

Backend verification is mandatory; it is not blanket permission to deploy.
Deploy when the user's task authorizes shipping the backend changes. Otherwise
request deployment approval or clearly scoped permission to push without it.
Before releasing a client that requires new server behavior, deploy and verify
the backward-compatible backend first; existing store clients must keep working.

## Live backend smoke procedure

- Use one disposable test room and clearly named test host/guest participants.
  Never join, inspect, mutate, or delete real users' rooms for a smoke test.
- Create the room, join the guest, issue authenticated one-use connection tickets,
  connect both WebSockets, and verify matching room snapshots.
- Verify clock ping/pong, an accepted host playback-state mutation, and delivery
  of that state to the guest. Keep synthetic tracks confined to the test room;
  no real account playback is needed to test the server protocol.
- Close the guest WebSocket and require a clean, bounded close, then reconnect
  using the same participant credentials and verify the latest room state.
- Exercise preparation readiness/deadline release, host takeover, queue actions,
  or other paths when affected by the change. Add real browser checks for
  browser-dependent behavior; protocol tests do not prove audible synchronization.
- Bound all network waits and respect rate limits. Always leave test participants
  through the authenticated leave endpoint in cleanup, so the empty test room
  expires. Report cleanup failures; never use broad storage deletion.
- `tests/browser/support/party-test-client.ts` and the browser flow/transport tests
  are protocol references, but currently target localhost. Do not describe their
  unmodified runs as production tests.

## Deployment and release completion

- `npm run build:backend` is `wrangler deploy --dry-run`: it DOES NOT deploy.
  Current GitHub CI builds/tests the backend but does not publish it. The
  tag-triggered publish workflow submits the extension only. Recheck workflows
  if automation changes; never infer deployment from a successful build.
- For an authorized backend deployment, preserve dashboard variables with
  `--keep-vars`, use `--strict` to surface conflicting remote changes, and annotate
  the version with the release/commit. Inspect conflicts instead of overriding
  them blindly. Verify the active version/traffic and repeat live smoke checks
  after deployment. Record the prior version before changing production.
- If Wrangler authentication is expired, request `npx wrangler login` and confirm
  `whoami` afterward. Do not create a temporary account or redirect the production
  auth configuration to `/tmp`. If only log-directory access is blocked, use
  `WRANGLER_LOG_PATH` for a temporary log path instead.
- Before an extension release, check Git tags, package/lockfile versions, the
  public store version, and pending dashboard submissions when accessible.
  Preserve separately updated store images/listing settings. Do not cancel or
  overwrite a pending submission without approval.
- Bump root/workspace/lockfile versions together for an extension release. Run
  `npm run verify:release-version -- vX.Y.Z` with the real version, then push the
  matching tag when release is authorized. Backend-only follow-ups may use their
  own Cloudflare version annotation without replacing an existing store tag.
- After any push, verify the remote commit/tag and follow the relevant GitHub
  workflow to its outcome. Report separately: pushed commit, test/CI results,
  live backend version/verification, and store submission/publication status.
  `PENDING_REVIEW` means submitted, not published or installed for users.

## Playback regressions to protect against

- Keep room connection/reconnection separate from joining local media playback.
  A WebSocket fix alone does not prove that a pending playback action is fixed.
- Do not pause an already-playing canonical track merely to reapply its state.
  Only pause for an authoritative pause or an intentional future start.
- Bound media-start waits; an unresolved `HTMLMediaElement.play()` promise must
  not keep a content-script request and the panel's pending action open forever.
  Verify playable media, seek completion, and actual track identity—not just URL,
  metadata, a `play` event, or a resolved command.
- Defer corrections during same-track buffering/ads. Serialize playback work,
  follow the newest canonical track, and discard stale work after leaving or
  changing sessions. A delayed result must not acknowledge the wrong track's
  preparation or move the room revision backward.
- Regression coverage must include already-playing media, never-settling play
  promises, delayed readiness/seeks, buffering/ads, overlapping track changes,
  session cancellation, and clean WebSocket close/reconnect. The `0.1.10` sync
  rewrite exposed a missing play timeout through an unconditional pause; do not
  rely solely on synthetic paused/ready-media happy-path tests.

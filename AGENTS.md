# EmDash Build

A chat-based site builder where users describe the site they want and an AI agent builds it in a Cloudflare Sandbox, with a live preview alongside the chat.

## Blank-builder prototype

New projects use the local `prototype/builder-cloudflare` scaffold. It provides EmDash, Astro, Tailwind 4, and source-owned accessible Astro primitives but no content schema or site design; the agent creates those from the brief. Public generated routes must remain Astro/vanilla JavaScript even though React stays configured for the EmDash admin. Existing persisted projects recover their own scaffold from Artifacts and are not replaced.

If present in the checkout, read `SPEC.md` for product context. Its blank-builder note and the architecture here describe the current prototype; its designer-template selection, worked examples, and tool table describe earlier designs.

## Stack

- **Worker**: Hono for HTTP, `agents` SDK for the BuilderAgent DO, `@cloudflare/sandbox` for containers
- **LLM**: Pi Durable runs Terra through AI Gateway. Entry drafting uses the AI SDK and suggestions use Workers AI.
- **Frontend**: React 19 + Tailwind CSS 4 + `@cloudflare/kumo` component library
- **Build**: Vite + `@cloudflare/vite-plugin` (single build for Worker + SPA)
- **Test**: Vitest 5 + `@cloudflare/vitest-plugin`
- **Formatting**: oxfmt (tabs for indentation)

## Directory Structure

```
src/
  worker/           # Worker entrypoint + BuilderAgent DO
    index.ts        # Hono app, sandbox proxy, agent routing
    agent.ts        # BuilderAgent DO, authentication, setup and accepted inputs
    builder/        # Pi lifecycle, actions, CMS tools, specialists, checkpoints and chat projection
    tools.ts        # Sandbox file/shell/unsplash tools
    prompts.ts      # buildInterviewPrompt + buildBuildPrompt (composes markdown sections)
    prompts/        # Prompt prose as markdown files (imported with ?raw)
      build-blank.md # Blank builder schema/design system prompt
      interview.md  # Shared interview behaviour
      interview-blank.md    # Domain-neutral schema/design intake
  client/           # React SPA
    components/     # Chat UI, preview panel, tool cards
    page-picks/     # What is picked on the page for the next message, and its chips
  page/             # The picking script that runs inside the preview (imported with ?script)
  shared/           # Shapes and helpers used by more than one side
  vite-env.d.ts     # Ambient declarations for "*.md?raw", "*.js?raw" and "*.ts?script" imports
preview-config/     # Astro config the preview's dev server starts with, kept outside the site
```

## Key Architecture Decisions

1. **The agent runs in a Durable Object**, not the Worker. The DO owns the conversation state (persisted in SQLite), the sandbox instance, and the agent loop. The Worker routes requests to the right DO.

2. **Standalone blank scaffolding.** The Sandbox image keeps the source of `prototype/builder-cloudflare` in `/home/user/.prepared` and its installed dependencies, with a warmed Vite cache, in `/home/user/site/node_modules`; each new project copies the source beside them. Nothing else may ship in `/home/user/site`: a `package.json` there means a project's site is in place. `scripts/warm-scaffold.mjs` boots the blank site during the image build to fill the cache and save the CMS tool definitions (`cms-tools.json`), and the build then deletes its database. No monorepo, public-template checkout, `GH_TOKEN`, or workspace links. EmDash itself is on npm (`emdash`, `@emdash-cms/cloudflare`). The pnpm store ships in the image, hard-linked to those dependencies, at the one path `PNPM_CONFIG_STORE_DIR` names in both the Dockerfile and `BASE_ENV`: pnpm refuses to add to a `node_modules` linked from another store, and without the store's files it downloads every package again. `exec` gives pnpm commands that change packages 60 seconds instead of 12. A package whose build script is not in `allowBuilds` installs without running it (`PNPM_CONFIG_STRICT_DEP_BUILDS`): as an error it would also fail every later restart and restore.

3. **There is no template-selection phase.** Provisioning begins immediately from `builder-cloudflare` while the agent runs a domain-neutral interview. Once MCP is connected, the agent creates the schema and frontend from the brief.

   The agent runs in two phases: an **interview phase** (first turn, only the optional `ask_questions` tool, domain-neutral intake from `prompts/interview-blank.md`) and a **build phase** (once provisioning is ready and any questions have been answered or skipped, full tools and rules from `prompts/build-blank.md` plus the scaffold's own `AGENTS.md` appended as `## Template-specific guidance`).

   The opening brief anchors a durable `initialGeneration` state. Interview, setup, and build assistant messages carry its ID, so the client shows one evolving activity card and an ordered timeline. Verified form submissions keep structured answers alongside model-readable text; freeform replies remain visible in chat. Stop, retry, and recovery retain this identity until a validated first site is ready. Later edits remain separate turns.

4. **Sandbox tools:** `read_file`, `read_files`, `write_file`, `write_files`, `edit_file`, `edit_files`, `exec`, `refresh_types`, `validate_site`, `search_unsplash`, `upload_media`, `view_preview`, and `offer_clone`. CMS operations (schema, content, taxonomy, settings) come from the EmDash MCP server at `/_emdash/api/mcp`, selected by `builder/cms/direct.ts` and classified in `builder/actions.ts`. `upload_media` does its `fetch`/download and `POST /_emdash/api/media` entirely **in the Worker** (via the public preview URL), so the bearer API token never enters the sandbox where the LLM has shell access. `run_cms_script` runs a short program of those CMS and media calls in a Dynamic Worker (Worker Loader binding `LOADER`, gated by `ENABLE_CMS_SCRIPTS`) with no network or bindings; each call runs the same tool object as a direct call, and the program is one mutation window with one preview refresh and checkpoint.

   A site's first build overlaps its slow steps. Its opening `run_cms_script` returns at once and runs in the background while the model writes the page (`runsInBackground` in `builder/actions.ts`). Tools that touch the CMS or the site wait for it, its outcome arrives with the next tool result, and a program cut off by a crash goes to owner review instead of running twice. The first build has no direct `upload_media`: photos are uploaded inside that program, by the id `search_unsplash` returned. Each write of the page also starts `pnpm validate` and the page look, and `validate_site` joins a typecheck that still covers the current source.

   The site-design skill is enforced by two checks. `design-check.ts` reads the source. The page look (`page-look.ts`, with `page-look.browser.js` running in the Sandbox's browser) measures the built home page at desktop and phone width for photos, layout variety, colour and one section of its own. It runs on first builds only, and stops failing `validate_site` after three failed revisions.

   Left alone, the model lays out every home page the same way: a headline beside a photo, then a painted band with a list. So each project is given a direction from its own id (`directions.ts`): poster, working page, pattern, window, overlap, catalogue or after dark. The build prompt carries that recipe and one fallback, the page names the one it follows in `data-direction`, and the page look checks its opening against it. The direction is assigned, not offered, because a model offered three took the same one for most briefs. `data-direction="own"` is allowed only when the brief lays out the page itself.

   Builder-managed files (`src/worker.ts`, `src/live.config.ts`, `wrangler.jsonc`, `.dev.vars`, `AGENTS.md`, and `.agents/skills/site-design/SKILL.md`, whose presence turns on the design check) are refused by `write_file`/`edit_file` (`.dev.vars*` also by `read_file`/`read_files`), and `exec` runs inside `guardProtectedFiles`, which restores any it changed. The guard catches mistakes, not a determined model, so the scaffold guidance that enters the system prompt is pinned in the agent's SQLite rather than re-read from the sandbox.

   The model has no deployment tool. User-initiated static WfP publishing remains behind the server-owned `ENABLE_PUBLIC_PUBLISHING` release flag and account/project authorization.

5. **State and secrets.** Non-sensitive session state (`siteReady`, `previewUrl`, `provisionError`, `persistenceError`) lives in the agent's durable `this.state` (persisted across DO eviction and broadcast to clients for UI; `validateStateChange` rejects client-sent state, so only the server writes it). The API token is a secret/server-only, persisted separately in the agent's SQLite (`this.sql`, `builder_secrets` table, key `apiToken`) and never broadcast. Cloudflare's `PiHarness` resumes model requests and child tasks. Every site tool call waits at the turn's site gate (`builder/site-gate.ts`) until the workspace is set up or restored and MCP has connected. The builder keeps the API token out of the transcript and specialist evidence.

6. **Sessions persist across sandbox sleep (via Artifacts/git).** A session lives at `/s/<uuid>`; the client mints the id in memory and only writes it to the URL on the first prompt, keeping `/` clean. The uuid is the DO name, the sandbox id, and the session's **Artifacts repo name** (`ARTIFACTS` binding, namespace `emdash-build`). Sandbox disk is ephemeral (gone when the idle container stops), so `backupSite` commits `SITE_PATH` and `git push`es it to the session's Artifacts repo after initial provisioning, after each successful mutating tool, and after each completed turn. The template `.gitignore` excludes `node_modules`/`dist`/`.astro` (reinstalled/rebuilt on restore) but **not** `.wrangler`, so the EmDash D1 + R2 local state (content + media) rides along. Opening an existing sidebar project calls `resumePreview` immediately: warm → reuse the stable preview URL; site dir gone → `git clone` the repo + restore dependencies + restart. An established site with no usable snapshot fails closed and is never replaced by a clean template. Only a site whose first build has not finished and whose first save never landed (`unsavedSetup` in `builder_secrets`) is set up again. If the agent or the owner (in Admin, counted by the Sandbox as `getOwnerEdits`) had used that site, its repository is checked for a save first, and the owner is told in the chat that changes may be missing, unless the build finished on the new site and only the agent had used the lost one. The Worker only mints short-lived, repo-scoped git tokens (`repo.createToken`); commit/push/clone run in the sandbox via `http.extraHeader` (token kept out of the remote URL and never echoed). This replaced the R2 `createBackup`/`restoreBackup` path, whose container-side exclude-file step failed on our custom image.

7. **The blank prototype replaces the visual quality floor with an authoring contract.** The agent designs schema, Astro components, routes, and Tailwind styling from scratch, using source-owned accessible primitives and repeated screenshot QA.

8. **Pi owns execution.** The Agents SDK `Sessions` store holds the display history. `builder/history.ts` seeds the Pi root with compatible saved messages before its first use. `builder/projection.ts` maps root events to stable UI messages for `src/client/use-builder-chat.ts`. Specialists see a bounded brief or preview, have no site tools, and return advisory results for the same revision.

9. **Sandbox proxy must be first.** In the Worker fetch handler, `routePreviewRequest(request, env)` must be called before any other routing. It sends preview hosts (`<port>-<project uuid>-<token>.<PREVIEW_HOSTNAME>`, or `.localhost` locally) to the project's Sandbox, which checks the token; other hosts never wake a Sandbox. It refuses the site's dev-only routes (`site-dev-routes.ts`: setup dev-bypass and dev-reset, the maintenance sweep, the scheduled-publish count): any path that begins with one once decoded and normalized, which covers the `.html` and `/index.html` forms Astro's dev server also routes there. The site's worker refuses them too. WebSocket upgrade responses must be returned unchanged; reconstructing the response drops the socket and breaks Vite HMR. The generated Astro config points HMR at the public preview host, never container-local `localhost:4321`. The site sees its own URL as `http://localhost:4321` (and `EMDASH_SITE_URL` says the same, for internal image fetches), so the Sandbox rewrites a `Location` naming that loopback address and port to the public preview origin (`publicPreviewLocation`); without it, EmDash's sign-in redirect sends the Admin frame to the viewer's own machine.

10. **Public preview HTML is last-known-good, not synchronous authoring traffic.** Astro's Cloudflare dev runner can hold a document request for tens of seconds while the agent is concurrently editing or using MCP, even when the page render itself takes milliseconds. `PreviewSnapshots` stores the last successful public HTML response per route in the Sandbox DO's SQLite, tagged with the content generation it was rendered at. Builder mutations (and dev-server restarts) bump the generation, then re-render `/` plus the routes builder clients report viewing (`setPreviewPath`) before broadcasting the iframe reload; CMS writes through the preview origin also bump it, and so does content EmDash's scheduled maintenance publishes: the site's worker counts it, and the Sandbox's minute alarm reads the count and has BuilderAgent refresh and reload the preview. Current snapshots are served immediately; older ones re-render canonically (credential-free) for up to 5s and otherwise fall back to the last good snapshot marked `STALE`. Responses negotiated on request headers (`Vary` beyond `Accept-Encoding`) are never cached. Credential-free misses populate it opportunistically; misses carrying cookies (e.g. after the Admin tab) seed it from a background canonical render. While the editor is stopped or still starting, a page request carrying cookies also gets its route's last good snapshot (`STALE` only if content changed since) instead of the Sandbox's 503 (`X-EmDash-Sandbox: stopped`). The Sandbox strips that marker and `X-EmDash-Preview-Cache` from the site's own responses and never stores them in a snapshot, and the preview does not retry a `STALE` page while the editor is waking, paused or not restored. A page left on a `STALE` copy retries, then polls `getPreviewRouteSnapshot` and reloads once the snapshot is current. CMS/admin/API traffic, assets and WebSockets always pass through to the live dev server.

11. **The Sandbox Durable Object drives the container (Sandbox SDK 1.0, `durable_object` scheduling).** `Sandbox` (`sandbox.ts`) starts its container through `ctx.container` and implements `SandboxOps` (`sandbox-ops.ts`), the only way BuilderAgent and the tools reach the container; `SandboxRuntime` (`sandbox-runtime.ts`) does the work: `bash -c` commands as uid 1001 with the image's environment restated (1.0 passes only PATH), `Files` for file I/O, background processes as directories of pid, output and exit code (`sandbox-processes.ts`), and quick tunnels. A container starts only through `ensureRunning`, which takes a lease from the global `SandboxCapacity` DO (`SANDBOX_MAX_CONCURRENT`); a site past the cap waits in a first-come queue and shows its place. Preview traffic never starts a container. The Sandbox's alarm stops the container after 10 minutes without activity (BuilderAgent work and preview page loads count, preview loads for at most two hours after BuilderAgent last used the container; HMR frames do not), once BuilderAgent says no work is under way and has saved the site; the client then shows the preview paused and resumes it when the tab is seen again. Preview URL tokens keep the 0.12 SDK's storage key (`portTokens`), so URLs issued before the switch keep working.

12. **Preview navigation bridge.** The preview is cross-origin to the app, so the Worker's proxy branch injects a small inline script (`preview-bridge.ts`, via HTMLRewriter, after the Sandbox cache so it never enters snapshots, Artifacts or deploys). It `postMessage`s path/title/links to the app origin (the preview host minus its first label) and accepts a `reload` command. `PreviewPanel` owns the iframe `src` imperatively, so reloads keep the current route. Every Admin load (first open, reload, resume, back/forward) goes through EmDash's `/_emdash/api/auth/dev-bypass?redirect=<path>`, so a lapsed editor session signs in again; if Admin still lands on EmDash's login page, it signs in by itself at most once per 15 seconds and otherwise says signing in failed, with a button to sign in again. An Admin page that loads without the bridge (the browser's own error page, a 503 while the editor starts) gets the builder's error screen, after a longer wait when the sign-in page is still moving on. While the editor wakes or restarts, Site and Admin show a waking screen over a page that has not loaded, never an error (a Site page already shown stays, holding still until the editor is back, with the address bar saying it is waking), and both retry a page that did not load once the editor is back (the Site's retry joins the reload the editor's return broadcasts, so a lost broadcast no longer leaves it failed).

13. **Picking on the page.** With the pointer button in the preview toolbar on, the owner presses something in the Site preview and a small box opens beside it for a comment; Enter attaches it to the message box, as many times as they like, and pressing its chip there leads back to it, on whichever page it is. All of it is sent as one ordinary chat message with `metadata.picks`, the comments also in its text, and answered by an ordinary reply. `src/shared/page-picks.ts` holds the shapes every part shares.
    - **The page** (`src/page/`, bundled into one inline script by the `?script` import of `scripts/page-script.ts` and injected beside the navigation bridge, never on Admin pages) names what is under the pointer in the owner's words, finds it again after a change, and outlines what the last `PicksView` from the builder says is picked. It says where the open thing is each time that moves, so the box, which the builder draws over the frame, stays beside it. It keeps no state, and is never sent what the owner writes. Everything it reports goes through `readPicksEvent`, because the page is the site's own code: a press counts only while the page has the keyboard.
    - **Marks.** The dev server starts with `preview-config/astro.config.mjs`, which wraps the site's own config and gives each element `data-eb="file:line:column"` and the CMS field it shows. It lives in the image, outside the site, so marks never reach the repository, an export or a published build. `scripts/warm-scaffold.mjs` starts Astro with the same config, or the image's Vite cache would not be reused.
    - **The agent** gets each thing's name, comment, text, field, code and page after the owner's words (`builder/picks.ts`), and acts on the likeliest meaning instead of asking.
    - **Changes** (`builder/changes.ts`). What each follow-up turn changed, with the old values, is kept in the project's SQLite (`builder_change_log`), and the last two such turns are given to the next one, because the model does not see the tool calls of earlier turns. That is how "put it back" restores the exact words. CMS writes read the old value first for this (`READS_OLD` in `cms/direct.ts`); no CMS tool reads an entry's terms, so those are said to be unknown.

## Bootstrap Flow

`BuilderAgent` checks the owner and records each accepted input once in the project's SQLite database. The project queue handles setup and saving around each Pi operation. Retries reuse the same operation ID.

The opening brief starts setup and the interview together. The only interview tool is `ask_questions`. A successful questionnaire ends that Pi operation so the next message can answer or skip it. Without a questionnaire the same input starts the build as soon as setup finishes.

Setup copies the scaffold into `/home/user/site`, starts Astro on port 4321, runs the development setup endpoint, and connects the EmDash MCP server. Only then does the browser get the preview URL: rendering the page earlier would slow the setup the model waits for. The first save uploads in the background. The agent pins the scaffold guidance in SQLite before composing the build prompt.

The first build's model starts once the scaffold and the image's CMS tool definitions are read, and its tool calls wait at the site gate until setup finishes. Setup that fails ends the turn at its first tool call. The blank page renders in the background once MCP has connected, and CMS calls wait up to 5 s for it.

The root can request a schema proposal or a preview review during the initial build. Independent reads can run together. Writes run in order, except that a first build's content program runs in the background beside the page being written. A lost write response requires reconciliation or owner review before another mutation. Stop cancels Pi and its children and waits for accepted changes before a new turn can start.

To finish a changed site, the root must validate it and receive a screenshot of the same revision in a request with tools disabled. The final save has a separate retry path. After eviction, `onStart` resumes the durable input at its recorded phase. An input already saving cannot run the model again.

Opening an existing session calls `resumePreview` without waiting for another message. Follow-up messages also call `recoverSite`: it reuses the warm sandbox, or starts a container and `git clone`s the session's Artifacts repo and restarts the dev server if the idle container was stopped. When the CMS tool definitions are known (live, or pinned in SQLite from the last connection) a follow-up starts the model at once; its tool calls wait at the site gate, a failed restore ends the turn at its first tool call with the restore's error, and no checkpoint is saved until the restore finds the site in place. Recovery never re-scaffolds an established project; missing or failed persistence is surfaced to the user instead.

## Conventions

- Tabs for indentation
- ESM only, `.js` extensions on relative imports
- `import type` for type-only imports
- Run `pnpm check` (tsc) after changes
- Run `pnpm format` (oxfmt) to format
- `UNSPLASH_ACCESS_KEY` lives in `.dev.vars` locally; push to secrets for deploy

## Pull requests

Write the title as `type(scope): subject`. When opening a PR with `gh` or the API, copy `.github/PULL_REQUEST_TEMPLATE.md` into the body and fill every section; the CLI does not load the template.

A PR that changes the front end (`src/client/`, `index.html` or `public/`) must show the change in its description, under `## Screenshots`, with either:

- before-and-after screenshots of every screen it affects, side by side in a two-column table, cropped to the changed area, at the same viewport and with the same content. For a new screen, the after state is enough: write "New screen" in the Before cell. Put extra states such as dark mode or a narrow panel in a collapsed `<details>` block.
- a video recording of the interaction, for changes that move: tabs, menus, animations, layout that reflows.

Describe the behaviour in text as well, and give every image alt text that names the screen and its state.

```markdown
| Before                                                      | After                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| ![Preview toolbar before the change, one row](./before.png) | ![Preview toolbar after the change, tabs over a browser row](./after.png) |

<details>
<summary>Dark mode</summary>

| Before                                            | After                                           |
| ------------------------------------------------- | ----------------------------------------------- |
| ![Dark preview toolbar before](./before-dark.png) | ![Dark preview toolbar after](./after-dark.png) |

</details>
```

In the GitHub web interface, drag or paste images and videos into the body. From GitHub CLI 2.99.0 or later, the repeatable `--attach` flag on `gh pr create|edit|comment` uploads them; a body reference such as `![alt](./after.png)` is replaced in place, and unreferenced files are appended. CLI uploads need write access to the repository.

```bash
gh pr create --body-file /tmp/pr.md \
	--attach './before.png#Preview toolbar before the change' \
	--attach './after.png#Preview toolbar after the change'
```

The `PR UI evidence` check (`scripts/check-ui-evidence.mjs`) fails a front-end PR whose description has neither a Before/After table with screenshots nor a video. Only a maintainer adds the `no-visible-ui-change` label, for front-end changes with nothing to see, such as a type-only refactor.

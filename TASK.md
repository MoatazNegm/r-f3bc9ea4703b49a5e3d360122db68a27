# Task (taking a check)

New files (yours): `features/five-s/server/checks.js`, exporting `register(app, ctx)`, `placeCheck(req, {area, sop, logId, user, photo}) -> Promise<{check_id}>`, `relinkCheck(req, checkId, logId)`.
Also yours: tests and `test-sheets/` files whose names start with `taking` (e.g. `tests/taking.test.js`, `test-sheets/taking-scenarios.md`).

## Existing files you change
- `(none)`

Change nothing else in existing behaviour. Files marked STUB are not yours. Files of other packages are not yours; do not write them, even when the specification below names them.
"Zqstore" = the remote store, "Zqfiles" = the file store, "Zqhost" = the serverless host.

## Success
- `npm install`, then `node check.js` passes.
- Every rule under "Exact rules" and every specification extract that concerns your files works, proved by your own tests.
- Run tests with `node --test tests/*.test.js`. Every test file ends in `.test.js` (a bare `node --test tests/` does not run them all).
- At least 5 scenarios per work item (W number) in `test-sheets/`; unit tests where logic is pure. A fake is used for every other package.
- Existing behaviour without the new fields is unchanged. This package has no screens.

## For every part
- Tables only through the shared schema (`schema5s.sql`). New ids are random text, never AUTOINCREMENT.
- Two servers: every change that names a claim goes through `claims.run`, claim and change together. A row protected by a claim is never also changed by a plain write. Background jobs write only when something really changed.
- Time is stored in UTC (ISO text), decided in plant time. A night shift belongs to the day it starts.
- Every write is audited through `ctx.logAudit` with before and after; after a claim only when it was won, never inside the batch. For floor staff (`scope.FLOOR` roles) the audit `user` is the role, and before/after hold no user name. Photos are logged as links, never bytes.
- Failed storage or database = nothing saved, answer 503 `{error}`.
- Rights are checked on the server for role and plant/line with `server/scope.js` (`inAssignment(..., {managers:true})`); outside scope: 404 for reads, 403 for writes. Settings errors also give `field` and `code`.
- An empty value in an old row means the first value of that column (use `COALESCE`, also in claim conditions). New rows name these columns; old rows are not rewritten.
- Sandbox databases: the timer and its alerts run on the master database only; a claim made in a sandbox stays inside it. Read `DATA-LAYER.md` before writing SQL (tables are views in a sandbox).

## Exact rules
Routes (all `requireAuth`, `forbidSystemAdmin`): `POST /api/5s/checks/start`, `POST /api/5s/checks/:id/frames`, `POST /api/5s/checks/:id/finish`, `POST /api/5s/checks/:id/read`, `GET /api/5s/checks/:id`, `GET /api/5s/checks/:id/photo` (`?frame=n`), `GET /api/5s/checks/:id/reference`. `:id` = `five_s_checks.check_id`.
Who may take a check: Machine Operator, Maintenance Technician, Supervisor, Continuous Improvement Lead, Plant Manager, active, area in their plant and line; else 403 (GET: 404). Admin: no. `frames` and `finish` also only the person who started it (403).
"Live area" = mode `trial`/`auto` and active. New rows: `engine='places'`. `quality_json` is shared with the reading package: merge into it, keep `started_at`, `near_duplicate:true`, `file_unblocked:true`.

### start `{id, area_id?|code?, type, product?, media}` → `{check, reference_url, safety_note?}`
`id` 8-64 of `[A-Za-z0-9_-]`; `type` `planned|end_of_shift|any_time|product_change`; `media` `photo|video`; bad value 400 with `field`. Area by `area_id` (`five_s_places.id`) or label `code` (case-insensitive, Arabic digits read as digits); none 404.
1. An existing check with this `id` by the same person for the same area: answer it, change nothing. Another person or area: 403.
2. Area not live: 409. `product` given and not an active product of the area: 400. Not given: the current product (`to_product` of the newest ended `changeover_runs` of the line) if the area has it. Layout = `refs.activeVersion(db, area.id, product)`; none: 400 `field:'product'` if the area has products and none is chosen, else 409.
3. Due check: an open `five_s_due` row of the area with `opens_at <= now <= grace_until` and product empty or equal (a non-`product_change` row is also met by the current product), earliest `due_at`; the rule's `media` (`photo|video|either`) must allow yours, else 409 `field:'media'`. If that window's rule has trigger `shift_end` (row reason `schedule`), `check_type='end_of_shift'` whatever was asked.
4. In one batch: every unfinished (`started`) places check of this person in this area → `cancelled` (claim `finish:<old id>`), and the new row `status='started'` with version, product, type, media, due_id, `submitted_by`, `submitted_role`, place_id/name, site, line, shift_no, `id = claims.newNumId()` (claim `start:<id>`). A lost claim: read again and retry. `start` changes no due check.

### frames `{frame_no, photo: data URL, live, camera_blocked?}` → `{ok:true, near_duplicate}`
`frame_no` 1 (photo) or 1-5 (video), else 400. `photo` = `data:image/jpeg|png|webp;base64,…` whose bytes start like that type, at most 8 MB, else 400 `field:'photo'`.
1. Cancelled check: 409 `code:'cancelled'`. The same number with the same file again: success. Same number, other file: 409. Check not `started`: 409.
2. `live` not true and the due rule's `source='live'`: 409 `code:'live_only'`, unless `camera_blocked:true`, which is accepted. A frame that is not live sets `five_s_checks.live=0` (all live: 1); not live without a blocked camera also marks `file_unblocked`.
3. A file identical (sha256) to any stored frame or reference photo: 409 `code:'copied'`, nothing stored.
4. Near-identical: a small perceptual hash of the JPEG (no new dependency; other types or unreadable files are never marked) stored in `phash`; same pixels as, or almost the same as, a frame of another check of this area → `near_duplicate:true` (answer and `quality_json`). A clearly different picture is not marked.
5. Store through `photoStore.save`, row in `five_s_check_frames` (claim `frame:<check>:<no>`, only while `started`). If not stored, remove the file again.

### finish → `{check}`
Cancelled: 409 `code:'cancelled'`. Already finished: the same success. Fewer than 1 frame (photo) or 3 (video): 409.
`status='pending'`, `submitted_at` = now. If the area is live, the open due row (as in start 3, preferring the one chosen at start) whose rule `media` the check meets, and whose `source` is not `live` when the check is `file_unblocked`, becomes `done` with this `check_id` **in the same batch** (claims `finish:<check>`, `due:<id>`); `due_id` of the check is that row or NULL. A `shift_end` window makes `check_type='end_of_shift'`, except a check of type `final` stays `final`. A lost claim: read again and decide again.

### read → `{check}`
Cancelled 409; still `started` 409; else `await reading.runReading(ctx, checkId, req)` and answer the check as it is now.

### GET
`check` = `{id, area_id, type, product, media, live:bool, status, result?, created_at (start time), quality?}`; `quality` = `quality_json.quality`, plus `near_duplicate:true` when marked. `reference_url` = `/api/5s/checks/<id>/reference`.
`GET /checks/:id` → `{check, findings, photo, reference_url, case_id?}`; `photo` = `/api/5s/checks/<id>/photo` or null. `findings` from `quality_json.findings` (`[{comp_key, kind, near?}]`, written by the reading package): `{comp_key, kind, place_no, name_en, name_ar, x, y, w, h}` from `five_s_components` of the check's version (for `extra`: the place numbered `near`; `name_en` = `quality_json.extras[k].description` for the k-th extra finding, `name_ar` ''). `photo`/`reference` send the bytes of the first (or asked) frame / the version's main photo with `res.setHeader('Content-Type', …)` and `res.end(buffer)`.
`register` registers a comment reader `five_s_check`: `{type, id, cycle:0, site, line}` for those who may view it; cancelled or out of scope: null.

### placeCheck (a routine confirm in a live area; `photo` data URL, `sop = {sop_id, title, window_start?, frequency_value?, product?}`, `user` = req.user, `area` = the `five_s_places` row)
Creates a **finished** check (`status='pending'`, media photo, one frame, `sop_id`, `sop_title`, `log_id`, `live` 1 only if `req.body.live === true`) and ends a matching open due row, in one batch (claim `linked:<new check>`). Type: no due row `any_time`; product-change row `product_change`; shift_end window `end_of_shift`; else `planned`. Uses `req`, `server/db` and `server/platform/audit` when `register` has not run. Throws (`err.status`) when it cannot be stored: not live 409, no layout 409, storage 503.
The same person confirming the same SOP window (`window_start`, else now minus `frequency_value` minutes, default 30) with the same file returns the stored check, unless superseded. The same file for another area in that same confirm is allowed; any other reuse, or a reference photo: 409 `code:'copied'`.

### relinkCheck(req, checkId, logId)
**After the SOP write** the classic check gets the number of the SOP row really written, if it is another one (`relink:`). In the same batch the other checks of that area with this number are marked superseded, and so are earlier checks of the same person and SOP window whose number has no SOP row (the SOP write had failed). If nothing of this applies, or the check itself was superseded meanwhile, there is nothing to do and the confirm is a success. If the step fails, the answer is "try again", and the repeat puts it right.
Superseded = `superseded_by` set to this check id. "No SOP row" = no `sop_compliance_logs.log_id` equal to that number. Storage `unavailable`: throw with `status` 503; a repeat succeeds.

## Specification extracts
Background for the rules above; rows and items about files that are not yours belong to other packages. Where an extract and "Exact rules" differ, "Exact rules" wins.

**W16. Taking a check: API.** Needs: W5, W15.
- Files: new `checks.js`; `ms5s.js` (`store`, `checkPhoto`, `/checks` list).
- API: `POST /api/5s/checks/start` (area or label code, type, product, media) → `POST /checks/:id/frames` (one per request, 1 for photo, 3 to 5 for video) → `POST /checks/:id/finish` → `GET /checks/:id`. Repeating a request does not make a second check: a repeated `finish`, or the same frame again, answers success. "The same frame" means same number **and** same file; a different file under a used number is refused.
- **One check id per attempt.** The phone makes a random check id when the camera screen is opened, and a new one for each further check, and sends it with `start`. The same id again gives back the same check (lost answer, resume on the open page); an id of another person or area is refused.
- **Unfinished checks.** A `start` with another id ends the person's unfinished check there as `cancelled` and creates the new one, in the same batch, with today's version, product and type. This also holds for `POST /cases/:id/final` (W22). A cancelled check takes no frame and no `finish`, is never read by the AI, never counts, and is in no list or figure. If its page is still open, the page says so and asks to start again with new photos.
- Until `finish`, a check changes no due check, no case and no clock. So a check that is left unfinished stops nothing.
- **Everything goes straight to Zqstore (W2)**, never on the normal flush: `start`, each frame and `finish`, with the keys named there. `finish` also ends the due check in the same batch.
- Rules: one check at a time per person and area; frames through `photoStore`; identical file as an earlier check or a reference refused; near-identical picture (small image hash) marked for the supervisor; "live" is recorded as reported by the client; a rule "live only" refuses a file unless the camera is blocked, then it is accepted, marked "not live camera" and shown to the supervisor. The version and product are fixed at the start.
- **Linked SOPs.** A 5S SOP confirm (`features/sops/server/index.js`) works as today. If its place is in trial or auto, its photo becomes a check with `engine = places`, also fulfils an open due check of that area, and the SOP counts as done whatever the result. The check is stored first, already finished and with its frame (`linked:`), then the SOP the normal way. If the check cannot be stored, the SOP is not saved either ("try again"). If the same person confirms the same SOP window again with the same file, because the first answer was lost, that is not a copied photo: the stored check is used again and gets the number of the SOP row now written (`relink:`, after the SOP).
- Classic **and set-up** areas keep today's `runCompare` with the mirrored main photo, and those checks stay `engine = classic`. So a linked SOP goes on working while the Admin sets the area up. The old sweep handles only `engine = classic`, empty included (B4).
- Permissions: Operator, Technician, Supervisor, CI Lead, Plant Manager in scope; Admin no.
- Accept: check left after frame 1, new start the next day and as a final photo: new check, only the new photo is judged; the same `start` sent twice, also to two servers: one check; two different starts at once: one unfinished check is left; `finish` and a new `start` at the same moment: the old check is finished or cancelled, never both; another file under a used frame number refused; `finish` fails on server A, is repeated on B, B stores the result, A comes back: the result is still there; the same for `start`, for a frame with its readings, and for a linked SOP confirm; lost connection between frames and resume; copied photo refused; SOP confirm on a classic, a set-up and a trial area; wrong line refused.

| Key | Protects | Condition beside the key |
|---|---|---|
| `slot:<slot key>`, `due:<due id>` | Creating a due check; ending it as done, missed or cancelled (W15) | Area in trial or auto; due check still open |
| `start:<check>` (the id made by the phone) | Creating a check in the new engine (W16) | No check with this id; that person has no other unfinished check there than the one cancelled in this batch |
| `linked:<check>`, `relink:<check>:<SOP log number>` | Creating a finished check from an SOP confirm (W16); giving a check, also a classic one (W3), the number of the SOP row really written | No row with this check id; the check exists and is not superseded |
| `frame:<check>:<frame_no>` | Creating a frame (W16) | Check started, not finished or cancelled, number free |
| `finish:<check>` | Finishing **or cancelling** a check (W16, W29) | Started, not finished or cancelled |

- Every key contains something that the change itself moves on, or protects something that happens only once. So no key can block a later correct change.

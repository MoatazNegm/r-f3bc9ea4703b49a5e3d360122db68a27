# Calls that leave this package
Stubs stand at the real paths. Tests may drive them through the state shown in each file.

## What your `register(app, ctx)` gets
`ctx = {db, masterDb, requireAuth, requireRole, forbidSystemAdmin, logAudit(table, id, action, user, before, after)}` (`db` follows the request's sandbox).
Register routes with `app.get/post(pathPattern, ...middleware, handler)` using **exactly** the path patterns in TASK.md, one call per route, no sub-router. A handler answers with `res.status(n).json(obj)`; `req.user = {username, role}`, `req.body`, `req.params`, `req.query`, `req.headers`.
Errors: `{error}` in plain words; input errors also `field`, `code`.

## `features/five-s/server/claims.js` (stub: works on the local database)
- `run(req|db, {keys:[string], guards:[{sql,params}], writes:[{sql,params}], last:[], tables:[name]}) -> Promise<{result:'won'|'lost'|'unavailable', id}>`
  A guard is a SELECT returning a row only while the record is still as read. All guards must hold and no key may be taken; then the keys are taken and the writes run, all together. In `writes`/`last` the text `{{mine}}` stands for "the claims are mine" (boolean SQL, no parameters); **every** statement contains it, e.g. `UPDATE t SET a = ? WHERE id = ? AND {{mine}}`, `INSERT INTO t (a) SELECT ? WHERE {{mine}}`. `tables` = tables changed. Pass `req` in a request, `db` from a job.
  `lost` = somebody else was first: read again and decide again. `unavailable` = nothing was saved. Tests set `claims.state.down = true`.
- `newId() -> string`, `newNumId() -> integer < 2^53`, `insertIfMine(table,row)`, `updateIfMine(table,set,where) -> {sql,params}`.

## `features/five-s/server/reading.js` (stub)
- `runReading(ctx, checkId, req) -> Promise` (resolves whatever happens to the AI; stores the result itself). The stub records `calls`.
## `features/five-s/server/refs.js` (stub)
- `activeVersion(db, areaId, product) -> {id, version_no, main_photo_id, photos:[], components:[], zones:[]}|null`.
## `server/photoStore.js` (stub)
- `save(dataUrl, baseName) -> {ref, path}`, `read(ref, mime) -> data URL|Buffer`, `remove(ref)`.
## `features/comments/server/comments.js` (stub)
- `registerReader(type, fn(req, id) -> record|null)`.

## Existing helpers (real files; use, do not edit)
- `server/scope.js`: `inAssignment(user, {site,line,product}, {managers:true})`, `lineHit(a, b)`, `FLOOR` (floor staff roles). `user` = the row of table `users` (username, role, site, lines, plants, products).
- `server/platform/audit.js`: `logAudit`.
- `features/site-time/server/msTime.js`: `siteWallShiftMin(site, ms)`; `features/andon/server/msAndon.js`: `shiftNoAt(plantWallMs)` (context in `server/msContext.js`: `planAt, shiftPlans, inScheduledShift`).

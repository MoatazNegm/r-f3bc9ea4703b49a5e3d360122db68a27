# Taking a check: scenarios (W16)

Automated in `tests/taking.test.js`. Every other package is its stub.

| # | Scenario | Expected |
|---|---|---|
| 1 | Operator starts a check by area or by label code typed with Arabic digits | 200, check `started`, reference link, safety note if set |
| 2 | Bad id, type or media; unknown area; Admin, wrong line or inactive user; area not live | 400 with `field`; 404; 403; 409 |
| 3 | No approved layout; area with products and none chosen; unknown product | 409; 400 `field:'product'`; 400 |
| 4 | The same start sent twice; the id used by another person or area | the same check; 403 |
| 5 | Check left unfinished, then a new start | old check `cancelled`, takes no frame and no finish |
| 6 | Another start wins between reading and writing | retried; one unfinished check is left |
| 7 | Same frame again; another file under a used number; a stored or reference photo | success; 409; 409 `code:'copied'` |
| 8 | Same pixels, or nearly, as another check of the area; a clearly different picture | marked `near_duplicate`; not marked |
| 9 | Live-only rule: a file, then a file with the camera blocked | 409 `code:'live_only'`; accepted, marked not live |
| 10 | Finish with too few frames; finish; finish again | 409; due check `done` with this check; same answer |
| 11 | Storage or claim fails at start, frame or finish, then a repeat | 503, nothing saved; the repeat succeeds |
| 12 | Read before and after finish; GET with findings, photo and reference; out of scope | 409 then 200; bytes sent; 404 |
| 13 | SOP confirm in a live area; lost answer; second area with the same file; other reuse | finished check; same check; allowed; 409 `code:'copied'` |
| 14 | SOP number differs from the one written; an earlier write of the window had failed | number corrected, others superseded; a repeat succeeds |
| 15 | All of the above inside a sandbox database | works; the live data is unchanged |
| 16 | A crafted JPEG: impossible code counts, or endless tables or segments | answered in under 2 s, frame stored, no hash, not marked |
| 17 | Area switched off between reading and writing a finish or a SOP confirm | finish succeeds, due check stays open; confirm 409, nothing stored |
| 18 | A file frame arrives while a finish with a live-only due check is on its way | finish succeeds, due check stays open |
| 19 | Label code over 64 characters, or megabytes, a list or an object in any field of start, frames or the photo query | 400 with `field` (404 for ids and the query) at once; nothing stored |
| 20 | Photo of exactly 8 MB; one byte more; `=` inside the data | accepted; 400 `field:'photo'`; 400 |
| 21 | Large JPEG whose scan takes long, and a lost claim meanwhile | other requests run during the scan; stored on the retry |
| 22 | SOP confirm with an over-long SOP id, window or log number; over-long title | 400 with `field`; title cut to 500 characters |
| 23 | Thousands of findings; thousands of earlier unwritten confirms | findings answered within a second; confirms all superseded in one batch, each audited, other requests run meanwhile |
| 24 | A frame that only marks the check; a frame that changes nothing on it | audit shows the mark before and after; no audit line for the check |
| 25 | Check of type `final` finished in a shift-end window | stays `final`, due check `done` |
| 26 | SOP confirm before `register` has run | check stored, due check ended, audited |
| 27 | Current product: other plant, similar line name, unfinished or older changeovers | only the newest ended one of the line and plant counts |

# Taking a check: scenarios

Tests: `tests/taking.test.js` (routes), `tests/taking-sop.test.js` (SOP confirms and relink), `tests/taking-picture.test.js` (near-identical pictures).

## W16 Taking a check: API
1. Start, send one photo, finish: the check is `pending` and its frame is stored.
2. The same `start` sent twice, also by two servers at once: one check. The same id from another person or for another area: 403.
3. A start with a new id while one is unfinished: the old check is `cancelled`; it takes no frame, no finish and no reading, and has no comment record. Two starts at once leave one unfinished check.
4. The same frame again (number and file): success, also after finish. Another file under a used number: 409. A video finishes only with 3 to 5 frames.
5. A file already used by another check or a reference photo: 409 `copied`, nothing stored.
6. A "live only" due check refuses a file with 409 `live_only`; with the camera blocked it is accepted and marked not live.
7. A wrong line, a wrong plant, the Admin or an inactive user: 403 on a write, 404 on a read.
8. Bad id, type, media, frame number or photo: 400 with `field`.
9. Two different starts on two servers, both read before either is stored, with and without an unfinished check before: one unfinished check is left, the other is `cancelled`.

## W15 Due checks ended by a check
1. Finish inside the window ends the earliest matching open due row with the check id, in the same batch.
2. The due row chosen at start is preferred at finish when it still matches.
3. A row not yet open, past its grace time, already missed or for another product stays as it is.
4. Area set back to set-up before finish: the check finishes, the due row stays open.
5. A `shift_end` window makes the check `end_of_shift`; a `final` check stays `final`.
6. A file sent without a blocked camera does not end a "live only" row.
7. Area set to classic or switched off after the read, just before the claim: the check finishes, the due row stays open; an SOP confirm is refused with 409, nothing is saved and the due row stays open.

## W2 Straight to the store, two servers, failures
1. The store is down at `start`: 503, no check; the repeat creates it.
2. The store or the file store is down at a frame: 503, no row, no file left; the repeat stores it.
3. The store is down at `finish`: 503, check still started, due row open; the repeat finishes both.
4. The same frame or the same finish from two servers at once: one row, one stored file, both answers succeed.
5. `finish` and a new `start` at the same moment: the old check is finished or cancelled, never both.
6. A sandbox keeps its checks and due changes to itself.

## W3 Linked SOP confirms
1. A confirm in a trial or auto area stores a finished check with its frame and ends a due row.
2. A classic or set-up area, no layout or the store down: the confirm throws and nothing is saved.
3. The same person, SOP window and file again: the stored check is returned; the same file in another area of that confirm is allowed; any other reuse is `copied`.
4. Relink gives the check, also a classic one, the SOP number really written; repeating it changes nothing.
5. Relink supersedes other checks of the area with that number and earlier failed tries of the same person and window.
6. A superseded check is neither relinked nor returned for a repeated confirm.

## Near-identical pictures
1. The same pixels saved again: marked for the supervisor.
2. A little noise on the same scene: marked.
3. A tool removed or a clearly different picture: not marked.
4. Large pictures are compared by their block averages.
5. Another area, PNG or an unreadable file: never marked.
6. A crafted file that repeats scans of a component: only the first scan is read, so the upload does not hold up the server.
7. A scan naming a component twice, a table outside its segment or far too many tables: the picture is stored, not marked.

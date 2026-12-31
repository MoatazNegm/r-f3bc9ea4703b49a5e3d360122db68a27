# W16 taking check scenarios

1. Start with an invalid phone id: the server returns 400 and identifies `id`.
2. Start with an unsupported check type: the server returns 400 and identifies `type`.
3. Start with unsupported media: the server returns 400 and identifies `media`.
4. Start for an unknown area: the server returns 404 and creates no check.
5. Register the package: all start, frame, finish, read, check, photo, and reference routes are mounted.

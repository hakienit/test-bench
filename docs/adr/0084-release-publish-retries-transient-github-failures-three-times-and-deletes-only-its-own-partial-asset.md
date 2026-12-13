# 0084: Release publish retries a transient GitHub failure three times and deletes only its own partial asset

Status: accepted
Ticket: TB-094d

## Context
[ADR 0083](0083-desktop-releases-are-built-and-published-from-the-maintainers-mac-with-the-gh-login-and-the-workflow-only-builds.md)
publishes from the maintainer's Mac with `scripts/release-publish.mjs`, which sent every GitHub call once: any failure after
the draft left the draft, and the maintainer deleted the draft and both tags by hand before running again. On the first
real run GitHub answered 408 to the small `SHA256SUMS` upload after the 209 MB dmg had gone through. A 408, a 429, a 5xx
or a dropped connection is transient; a rerun after the manual cleanup worked unchanged. GitHub has no resumable upload,
and a write whose answer was lost may still have landed (a draft, an `install.sh` commit, a partial asset).

## Decision
- Every request of `publish` (the checks, the contents calls, the draft, the uploads, the asset deletion, the download
  through the asset host and its body, the final `PATCH`) is sent up to 3 times. It is sent again only after 408, 429,
  any 5xx, a thrown `fetch` or a download body that cannot be read (a JSON answer that cannot be read is reported at once, not retried); the waits are 2 s and 5 s, fixed (`deps.sleep`, injected).
  401, 403, 404, every other 4xx, a redirect that breaks the rules and a SHA-256 mismatch stop at once, as before.
  Each retry logs one redacted line; the error after the last attempt is the text of ADR 0083's script, unchanged.
- A write is never repeated blind. Before a new attempt: the draft `POST` reads the release list and adopts a draft
  of this tag (safe, because the first call of the run proved that no release of the tag existed) or stops if a
  published one appeared; the `install.sh` step starts again from its `GET` and sends `PUT` only if the bytes still
  differ; an upload reads the draft's asset list, keeps an asset of that name that is `uploaded` with the file's
  size, and otherwise deletes it before uploading again.
- The only `DELETE` the script can send is `/repos/hakienit/test-bench-releases/releases/assets/<id>`, for an asset of
  the draft this run created or adopted, named like the file about to be uploaded. Never a release, a tag, a
  repository file or an asset of another name.
- No resume: after the retries are used up, the run stops, the tag and the draft stay, and the cleanup is the manual
  one of `deploy/README.md` section 9. The draft is not deleted by the command.
- The token rules of ADR 0083 do not change: read once after the push proof, redacted everywhere, sent only to
  `api.github.com` and `uploads.github.com` with `redirect: "manual"`; a retry carries the same header, and the asset
  host gets none.

## Consequences
- Easier: one transient failure no longer costs a manual cleanup; the happy path sends the same requests as before.
- Harder: a failing call adds up to 7 s of waiting, and a failed dmg upload is sent again in full. The script now has
  a delete path, kept to one route and one asset of its own draft. If the answer of the third `POST` of the draft is
  lost, the error says "was not published" while a draft may exist; the release list shows it.
- Security: no wider reach for the credential; the new `DELETE` is the only destructive call and is pinned by test.
- Local mode and hosted mode: unchanged; only the release script runs on the maintainer's Mac.
- No migration. Rollback: revert the script to its single-attempt `call`; the runbook's manual cleanup still works.

## Alternatives
- Do nothing (manual cleanup and rerun, as on 2026-12-13): costs a draft and two tag deletions per transient failure.
- A resume mode that reuses the pushed tag, the draft and `install.sh`: covers failures past the retries too, but must
  relax the refusals that stop a double release and prove a half-made draft intact; revisit only if retries fall short.
- Delete the own draft after the retries: the tag on `hakienit/test-bench` stays anyway, so the manual step remains.

## Summary

What changes and why, in a few sentences.

## Changes Made

- `path/to/file.ts`: what changed in it

## Verification

- [ ] `pnpm check` (coupling guard, licences, third-party notices, typecheck, tests, build)
- [ ] `pnpm test:e2e`
- [ ] `pnpm test:visual` (UI changes)
- [ ] Manual check: what you tried by hand

## Related Issues

Closes #

## Checklist

- [ ] No secrets, tokens, customer data or local paths in the diff
- [ ] New dependencies have a permissive licence and `THIRD_PARTY_NOTICES.md` is regenerated (`pnpm notices`)
- [ ] No client names or other testing products in source (the coupling guard passes with the private denylist)
- [ ] Commits follow Conventional Commits and carry no AI attribution

<!--
Credit: merge requests carry no AI attribution. A merge request opened by Test Bench ends with one
"## Contributors" section naming Test Bench; leave it as it is.
-->

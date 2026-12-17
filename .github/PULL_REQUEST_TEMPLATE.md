## ELI5

<!-- One or two sentences in plain language. No jargon. What does a user notice? -->

## What Changed

<!-- Before and after as the user experiences it, plus the mechanism you changed. Keep scope tight. -->

## Why

<!-- The problem this solves, and why this approach over the alternatives you considered. -->

## Linked Issue

<!-- Public GitHub issues, discussions or pull requests only. Fixes #123 for a complete fix, Refs #123 for a partial one. Do not cite a private tracker identifier, the tracker name or its host. Write "No public issue" when there is none. External contributors must link an issue. -->

No public issue

## Visual Proof

<!-- Attach screenshots or a short video. When the change alters an existing surface, include before and after in a form a reviewer can switch between. Do not describe what a screenshot would show: attach the image. If this PR cannot produce visual proof (docs, CI, backend-only, dependency, release), write exactly `No visual proof` and at most one short clause saying why. Attach with the gh image extension or drag and drop; never commit files. -->

## Testing

<!-- What you ran or clicked, and what you observed. Name the platforms you actually tested where it matters. -->

- [ ] Manually tested locally
- [ ] Automated tests added or updated, or explained below why not
- [ ] Each added test fails without this change

## Performance

<!-- Does this run more often, do more work, or use more memory? Hot paths, disk, subprocesses, scale. How you measured, or how you reasoned. Most changes need one line. -->

None, because

## Risk

<!-- What could break, for whom, and how to back it out. Name the riskiest part. Cover saved data or settings, older clients or nodes, other platforms, and mixed-version operation. -->

**Mixed-version behaviour:** does this change affect a control instance and a remote node on different versions, in either upgrade order? If yes, state what each side does; if not, say `does not apply`.

**Level:** <!-- Low, Medium, High -->

## Checklist

- [ ] Small and focused, one concern
- [ ] What changed and why explained
- [ ] Risk stated, with the back-out
- [ ] Docs impact listed: for user-facing changes, fixes included, each affected docs page, tutorial or screenshot is updated, unchanged with a reason, or deferred with a follow-up
- [ ] Before/after screenshots attached, or `No visual proof` with a one-line reason
- [ ] Self-reviewed for correctness, security and performance
- [ ] Lint, typecheck, tests and build pass locally, or CI covers them
- [ ] Database changes are additive and forward-only, and rolling back is safe
- [ ] No secrets, credentials, real hostnames or IPs

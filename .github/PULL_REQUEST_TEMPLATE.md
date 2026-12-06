## ELI5

<!-- One or two sentences in plain language. No jargon. What does a user notice? -->

## What Changed

<!-- Before and after as the user experiences it, plus the mechanism you changed. Keep scope tight. -->

## Why

<!-- The problem this solves, and why this approach over the alternatives you considered. -->

## Linked Issue

<!-- Fixes #123 for a complete fix, Refs #123 for a partial one. External contributors must link an issue. -->

Fixes #

## Visual Proof

<!-- Required for UI or behaviour changes. Before and after that can be switched or tabbed. Use a video when motion matters. If there is none, write N/A and why. Attach with the gh image extension or drag and drop; never commit files. -->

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

**Level:** <!-- Low, Medium, High -->

## Checklist

- [ ] Small and focused, one concern
- [ ] What changed and why explained
- [ ] Risk stated, with the back-out
- [ ] Before/after proof attached, or N/A with reason
- [ ] Self-reviewed for correctness, security and performance
- [ ] Lint, typecheck, tests and build pass locally, or CI covers them
- [ ] Database changes are additive and forward-only, and rolling back is safe
- [ ] No secrets, credentials, real hostnames or IPs

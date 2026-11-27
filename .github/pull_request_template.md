## What changed, and why

<!-- Describe the behaviour, not only the diff. -->

## Contract coverage

<!-- Name the test in test/ that pins this. If none does, say why not. -->

## Checks run

- [ ] `bun run check`

## Boundaries

- [ ] No new WordPress site credential, site token or authenticated site request
- [ ] No deletion, reset or DNS-write surface added
- [ ] No provider credential can reach output, an error, a log, a URL or argv
- [ ] No workflow gained a provider credential

## Left out of scope

<!-- Anything you deliberately did not do. -->

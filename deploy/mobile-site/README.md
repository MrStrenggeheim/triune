# Triune mobile help pages

These are unpublished drafts for the free, existing-account companion.
The [store worksheet](disclosures.md) tracks the evidence and unresolved decisions.
The site has no JavaScript, form handler, analytics or remote assets.

## Local review

Run from the repository root with the installed development environment and Chromium.
Choose fresh output directories for each run.

```sh
heavy-job -- .venv/bin/python -B -m pytest -p no:cacheprovider -p no:rerunfailures -q deploy/mobile-site
heavy-job -- env PYTHONPATH=. .venv/bin/python -B deploy/mobile-site/review.py artifacts/distribution-086/site-review
```

The browser check builds a preview, serves it briefly on loopback and blocks browser requests outside the local project.
It checks three widths in both appearances and saves one image per page beside `preview/`.
The following commands serve a manual preview without browser automation.

```sh
heavy-job -- .venv/bin/python -B deploy/mobile-site/build_site.py preview artifacts/distribution-086/site-manual
heavy-job -- .venv/bin/python -m http.server 8760 --bind 127.0.0.1 --directory artifacts/distribution-086/site-manual
```

Open [Privacy](http://127.0.0.1:8760/triune/privacy/), [Support](http://127.0.0.1:8760/triune/support/) and [Deletion](http://127.0.0.1:8760/triune/deletion/).
Check the preview warning, keyboard skip link, current page, report steps and operator versus publisher contacts in both system appearances.
Preview contacts are deliberately inactive.
Stop the server with Ctrl+C.

## Release output

`build_site.py release --help` lists the required public values.
Supply only owner-approved prose and public-facing addresses for private correspondence.
All arguments appear in the generated pages.
Never provide credentials, private personal details, internal inbox URLs or a report submission endpoint.

| Required argument | Decision to confirm |
| --- | --- |
| `--publisher` | Public name matching both listings |
| `--support-email` | Monitored private support mailbox, including failed reports |
| `--privacy-email` | Monitored privacy, access and deletion mailbox |
| `--report-retention` | Complete sentence covering comments, resolved records, expiry and exceptions |
| `--report-response` | Complete sentence covering review, escalation and response targets without promising direct replies |
| `--mail-retention` | Complete sentence covering support and privacy correspondence, including exceptions |

The builder rejects missing fields, common placeholders, malformed email addresses and existing destinations.
It cannot establish identity, deliverability, lawful processing, operational readiness or accuracy.
Reconcile the approved wording with the [actual inbox process](../mobile-reports/README.md) and each supported operator before release.

The output is a local web root.
Serve **the contents of `OUTPUT/triune/`** under the publisher’s HTTPS `/triune/` path.
Keep the logo, licenses and notices alongside the pages.
Do not add another `triune/` directory, expose the source directory or publish review output.
The builder does not publish or check the target host.

After confirming the publisher’s address, set `baseURL` in [mobile-site.json](../../web/platform-assets/mobile-site.json) to the HTTPS origin followed by `/triune`, with no trailing slash.
The default value is JSON `null`.
Unconfigured builds omit the public links.
Review the production pages from an external network, then run this check in the release checkout.

```sh
.venv/bin/python -B scripts/mobile_release_check.py --require-live-site
```

Use the printed URLs for the store forms.
The public pages must load directly over HTTPS.
A redirect, placeholder or unavailable page blocks distribution.
Review every language, both mailboxes and the publisher identity separately.

Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).

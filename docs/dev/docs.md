# Building Documentation

This documentation is built using [MkDocs](https://www.mkdocs.org/) and the [Material for MkDocs theme](https://squidfunk.github.io/mkdocs-material/).

The source files are in the `docs/` directory of the [client registry repository](https://github.com/DIGI-UW/client-registry), and all configuration is in `mkdocs.yml` at the root of the repository. PDF export using [mkdocs-pdf-export-plugin](https://github.com/zhaoterryy/mkdocs-pdf-export-plugin) is configured in `mkdocs.yml` but currently commented out.

Edits to docs are made on the `main` branch. The `docs` GitHub Actions workflow publishes them with [mike](https://github.com/jimporter/mike) to the `gh-pages` branch, and from there to [https://digi-uw.github.io/client-registry/](https://digi-uw.github.io/client-registry/). Each version of the docs is a folder of the site, chosen with the version selector in the header:

- `dev` is the docs on `main`, republished on each push.
- `1`, `2`, `3`, `4`, ... are the docs of the most recent stable release of each major version, republished by each release. Pre-releases are not published.
- `latest` is an alias for the newest major version, and the site's root redirects to it.

To publish the docs of an earlier release, run the `docs` workflow by hand with its tag, e.g. `3.0.0`. The `gh-pages` branch is only modified by that workflow and should never be edited by hand.

To preview the versioned site locally, install the packages in `requirements.txt`, run `mike deploy dev` (which commits to your local `gh-pages` branch without pushing) and then `mike serve`.

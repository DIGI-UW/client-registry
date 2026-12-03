# Building Documentation

This documentation is built using [MkDocs](https://www.mkdocs.org/) and the [Material for MkDocs theme](https://squidfunk.github.io/mkdocs-material/).

The source files are in the `docs/` directory of the [client registry repository](https://github.com/DIGI-UW/client-registry), and all configuration is in `mkdocs.yml` at the root of the repository. PDF export using [mkdocs-pdf-export-plugin](https://github.com/zhaoterryy/mkdocs-pdf-export-plugin) is configured in `mkdocs.yml` but currently commented out.

Edits to docs are made on the `main` branch. On each push to `main`, the `docs` GitHub Actions workflow runs `mkdocs gh-deploy`, which publishes the site to the `gh-pages` branch and from there to [https://digi-uw.github.io/client-registry/](https://digi-uw.github.io/client-registry/). The `gh-pages` branch is only modified by that workflow and should never be edited by hand.

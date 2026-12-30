# Fork Rules (Local Build & Internal Projects)

## 1. Internal Projects & Open-Source Policy
- **`main` is public & open-source:** must always work out-of-the-box for any user who clones it (no WIP features, no hardcoded local paths, no secrets, graceful fallbacks for optional tools).
- **One branch per internal project (`proj/<name>`):** develop major changes off `main` (local or non-main branch) until finished and audited. Never push WIP projects (such as `proj/ask-agy`) to `origin/main`.
- **Audit gate before merging to `main`:** complete UX, portability check, passing tests/checks, and `frontend/dist` build passing.

## 2. Local Frontend Build Rule

The local Windows shortcut (`Stirling-PDF.lnk` -> `scripts/windows/launch-stirling.ps1` -> `scripts/windows/serve-dist.mjs`) serves `frontend/dist` directly.

- After **any** change under `frontend/`, you **MUST** rebuild `frontend/dist` before finishing by running `cd frontend && npx vite build` (or `task frontend:build`).
- This rule overrides any generic guidance against running build scripts manually.

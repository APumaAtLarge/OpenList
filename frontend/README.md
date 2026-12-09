# OpenList frontend

This directory contains the frontend source for the OpenList build. It was imported from [OpenList-Frontend at `2ee108f`](https://github.com/OpenListTeam/OpenList-Frontend/commit/2ee108f) with the local PSD preview changes from `e8e7b26`. The frontend retains its [MIT license](LICENSE).

The checked-in locales include the upstream `edge` translation snapshot from December 9, 2026. Release and Docker builds compile the frontend with these sources and the committed pnpm lockfile.

Use Node.js 24 with Corepack. From the repository root, `bash build.sh dev web` builds the frontend into `public/dist` for embedding in the Go server. Use `corepack pnpm --dir frontend dev` for the Vite development server after installing frontend dependencies.

#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

corepack pnpm install --frozen-lockfile
node scripts/i18n.mjs
corepack pnpm build
cp LICENSE dist/LICENSE
node -p '"v" + require("./package.json").version' > dist/VERSION

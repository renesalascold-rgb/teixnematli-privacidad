#!/usr/bin/env bash
# Busca secretos en todo el historial y revisa los flujos de Actions. Deja los resultados para agente.mjs.
set -euo pipefail
version=8.24.3
sha=9991e0b2903da4c8f6122b5c3186448b927a5da4deef1fe45271c3793f4ee29c
cd "$RUNNER_TEMP"
curl -fsSL --retry 3 -o g.tgz "https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_linux_x64.tar.gz"
echo "$sha  g.tgz" | sha256sum -c --quiet
tar xzf g.tgz gitleaks
cd "$GITHUB_WORKSPACE"
"$RUNNER_TEMP/gitleaks" git . --config .github/seguridad/gitleaks.toml --redact --no-banner --log-level error \
  --exit-code 0 --report-format json --report-path "$RUNNER_TEMP/gitleaks.json"
pipx run zizmor==1.33.1 --offline --no-progress --no-exit-codes --format json .github/workflows > "$RUNNER_TEMP/zizmor.json" || true
{
  echo "GITLEAKS_JSON=$RUNNER_TEMP/gitleaks.json"
  echo "ZIZMOR_JSON=$RUNNER_TEMP/zizmor.json"
  echo "SALIDA_AGENTE=$RUNNER_TEMP"
} >> "$GITHUB_ENV"

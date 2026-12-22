#!/usr/bin/env bash
# Publicación del panel de venta y códigos en Cloud Run (proyecto de Nova School, nova-school-f4f9c).
# NUNCA toca Saber 11: cada comando lleva --project nova-school-f4f9c.
#
#   bash scripts/publicar.sh primera <commit>     Crea el servicio panel-profesores y lo revisa.
#   bash scripts/publicar.sh probar <commit>      Versión nueva sin tráfico (etiqueta «prueba») y la revisa.
#   bash scripts/publicar.sh promover             Pasa todo el tráfico a la última versión.
#   bash scripts/publicar.sh revertir <revisión>  Vuelve a una revisión anterior.
#   bash scripts/publicar.sh estado
#
# La primera vez, pasar también (no son secretas, pero no se guardan en el repo):
#   MAIL_FROM="Nova School <...>" TIENDANUBE_CONTACT_EMAIL=... [MAIL_REPLY_TO=...] bash scripts/publicar.sh primera <commit>
# Después se conservan. Las claves van en Secret Manager: panel-admin-passcode, tiendanube-app-secret, resend-api-key.
set -euo pipefail
SERVICE=panel-profesores
REGION=us-central1
PROJECT=nova-school-f4f9c
SA="panel-profesores@${PROJECT}.iam.gserviceaccount.com"
URL_FIJA="https://profesores.virtualplanet-edu.co"  # dirección pública (correos y /entrar)
SECRETS="ADMIN_PASSCODE=panel-admin-passcode:latest,TIENDANUBE_APP_SECRET=tiendanube-app-secret:latest,RESEND_API_KEY=resend-api-key:latest"
# Clave de la tarea diaria de vencimientos (Cloud Scheduler). Si el secreto no existe, la tarea queda cerrada.
if gcloud secrets describe panel-cron-secret --project "$PROJECT" >/dev/null 2>&1; then
  SECRETS="$SECRETS,CRON_SECRET=panel-cron-secret:latest"
fi
VARS="FIRESTORE_PROJECT_ID=${PROJECT},TIENDANUBE_APP_ID=54002,APP_URL=${URL_FIJA}"
for extra in MAIL_FROM TIENDANUBE_CONTACT_EMAIL MAIL_REPLY_TO; do
  if [ -n "${!extra:-}" ]; then VARS="$VARS,$extra=${!extra}"; fi
done
G() { gcloud run "$@" --region "$REGION" --project "$PROJECT"; }

revisar() {
  local URL="$1" fallo=0
  for path in / /admin.html /entrar.html; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$URL$path"); echo "  $path → $code"; [ "$code" = 200 ] || fallo=1
  done
  code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/server.js"); echo "  /server.js → $code (se espera 404)"; [ "$code" = 404 ] || fallo=1
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'x-admin-passcode: clave-equivocada-123' "$URL/api/admin/accesses"); echo "  administrador con clave equivocada → $code (se espera 401)"; [ "$code" = 401 ] || fallo=1
  echo "  configuración: $(curl -s "$URL/api/admin/config")"
  return $fallo
}

desplegar() {
  local COMMIT="$1"; shift
  DIR="${TEMP:-/tmp}/panel-deploy-$COMMIT"
  git worktree remove --force "$DIR" 2>/dev/null || true # restos de una publicación anterior
  git worktree prune
  git worktree add --detach "$DIR" "$COMMIT" -q
  trap 'cd - >/dev/null 2>&1; git worktree remove --force "$DIR" 2>/dev/null || true; git worktree prune' EXIT
  ( cd "$DIR" && G deploy "$SERVICE" --source . --allow-unauthenticated --service-account "$SA" \
      --update-env-vars "$VARS" --update-secrets "$SECRETS" --memory 512Mi --max-instances 2 --quiet "$@" )
}

case "${1:-}" in
  primera)
    desplegar "${2:?Falta el commit}"
    URL=$(G services describe "$SERVICE" --format='value(status.url)'); echo "Dirección: $URL"
    revisar "$URL" && echo "PUBLICADO Y REVISADO." || { echo "La revisión encontró fallas." >&2; exit 1; } ;;
  probar)
    desplegar "${2:?Falta el commit}" --no-traffic --tag prueba
    URL=$(G services describe "$SERVICE" --format='value(status.traffic.url)' | tr ';' '\n' | grep -m1 'prueba---')
    echo "Enlace de prueba: $URL"
    revisar "$URL" && echo "PRUEBA OK. Siguiente: bash scripts/publicar.sh promover" || { echo "LA PRUEBA FALLÓ." >&2; exit 1; } ;;
  promover)
    G services update-traffic "$SERVICE" --to-latest --quiet
    revisar "$(G services describe "$SERVICE" --format='value(status.url)')" ;;
  revertir)
    G services update-traffic "$SERVICE" --to-revisions "${2:?Falta la revisión}=100" --quiet ;;
  estado)
    G services describe "$SERVICE" --format='yaml(status.url,status.traffic)' ;;
  *) sed -n 2,15p "$0"; exit 1 ;;
esac

#!/bin/bash
# Deploys the current branch to the auto-mode site, which is separate from the main one:
#   site     https://research-ideation-auto.web.app
#   backend  Cloud Run service arcidea-backend-auto
# Nothing here touches the main site or its backends.
# Usage: scripts/deploy-auto.sh [backend|frontend]   (both when left out)
#        scripts/deploy-auto.sh keys   copies the main backend's settings, API keys
#                                      included, to this one; again when a key changes
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=research-ideation-tracking
SERVICE=arcidea-backend-auto
# The only sites the backend answers, so a fork can't use it, or the keys on it.
ALLOWED_ORIGINS=https://research-ideation-auto.web.app,https://research-ideation-auto.firebaseapp.com
PART=${1:-all}

if [[ $PART == keys ]]; then
    KEYS=$(mktemp) # readable by this user only
    trap 'rm -f "$KEYS"' EXIT
    export ALLOWED_ORIGINS # this replaces every setting on the service, so it goes along
    gcloud run services describe arcidea-backend --project "$PROJECT" --region us-central1 --format=json |
        python3 -c 'import json, os, sys
env = json.load(sys.stdin)["spec"]["template"]["spec"]["containers"][0]["env"]
settings = {e["name"]: e["value"] for e in env if "value" in e}
json.dump({**settings, "ALLOWED_ORIGINS": os.environ["ALLOWED_ORIGINS"]}, sys.stdout)' > "$KEYS"
    gcloud run services update "$SERVICE" --project "$PROJECT" --region us-central1 --env-vars-file "$KEYS" --quiet
    echo "Copied the settings of arcidea-backend to $SERVICE."
    exit 0
fi

if [[ $PART == all || $PART == backend ]]; then
    # Only committed files are uploaded, so local keys never leave this machine.
    if [[ -n $(git status --porcelain backend) ]]; then
        echo "Commit the changes in backend/ first." >&2
        exit 1
    fi
    SOURCE=$(mktemp -d)
    trap 'rm -rf "$SOURCE"' EXIT
    git archive HEAD:backend | tar -x -C "$SOURCE"
    # Settings already on the service (its keys) are kept.
    gcloud run deploy "$SERVICE" --source "$SOURCE" --project "$PROJECT" --region us-central1 \
        --no-invoker-iam-check --max-instances 3 --update-env-vars "^|^ALLOWED_ORIGINS=$ALLOWED_ORIGINS" --quiet
fi

if [[ $PART == all || $PART == frontend ]]; then
    npx tsc --noEmit -p .
    BACKEND_URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region us-central1 --format='value(status.url)')
    VITE_API_BASE_URL=$BACKEND_URL VITE_AUTO_MODE=1 VITE_STORAGE_SPACE=auto-mode \
        npx vite build --outDir dist-auto --emptyOutDir
    npx firebase deploy --only hosting --config firebase.auto.json --project "$PROJECT"
fi

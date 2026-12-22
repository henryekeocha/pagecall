#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAMESPACE="incident-demo"

kubectl apply -f "${ROOT}/k8s/checkout-api-v2-broken.yaml"
kubectl -n "$NAMESPACE" annotate deploy/checkout-api \
  kubernetes.io/change-cause="rollout checkout-api v2.0.0-rc1 with missing CHECKOUT_DB_DSN" \
  --overwrite

echo "Waiting for CrashLoopBackOff on checkout-api..."
for _ in $(seq 1 30); do
  if kubectl -n "$NAMESPACE" get pods -l app=checkout-api -o jsonpath='{range .items[*]}{.status.containerStatuses[0].state.waiting.reason}{"\n"}{end}' | grep -q CrashLoopBackOff; then
    kubectl -n "$NAMESPACE" get deploy,po
    echo "Fault injected. checkout-api is failing readiness."
    exit 0
  fi
  sleep 2
done

kubectl -n "$NAMESPACE" get deploy,po
echo "Fault applied. Pods may still be starting; re-check with kubectl -n incident-demo get po" >&2

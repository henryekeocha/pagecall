#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER_NAME="${CLUSTER_NAME:-incident-demo}"
NAMESPACE="incident-demo"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

need kubectl

if command -v kind >/dev/null 2>&1; then
  if ! kind get clusters | grep -qx "$CLUSTER_NAME"; then
    echo "Creating kind cluster ${CLUSTER_NAME}..."
    kind create cluster --name "$CLUSTER_NAME"
  else
    echo "Using existing kind cluster ${CLUSTER_NAME}."
  fi
  kubectl cluster-info --context "kind-${CLUSTER_NAME}" >/dev/null
elif kubectl cluster-info >/dev/null 2>&1; then
  echo "Using the current kubectl context."
else
  echo "Install kind or point kubectl at a k3s/cluster context, then re-run." >&2
  exit 1
fi

kubectl apply -f "${ROOT}/k8s/namespace.yaml"
kubectl apply -f "${ROOT}/k8s/rbac.yaml"
kubectl apply -f "${ROOT}/k8s/checkout-api-v1.yaml"
kubectl -n "$NAMESPACE" rollout status deploy/checkout-api --timeout=120s

TOKEN="$(kubectl -n "$NAMESPACE" get secret pagecall-token -o jsonpath='{.data.token}' | base64 --decode)"
SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"

cat <<EOF

Cluster is ready.

Export these for live mode. The Kubernetes API must be reachable from the Worker.
For a local kind API, put a TLS-terminated tunnel in front of ${SERVER}.

  export K8S_MODE=live
  export K8S_NAMESPACE=${NAMESPACE}
  export K8S_API_URL=${SERVER}
  export K8S_BEARER_TOKEN=${TOKEN}

Then inject a fault:

  ./scripts/fault-inject.sh
EOF

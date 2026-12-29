# pagecall

Real-time voice incident commander for on-call engineers. A caller reaches a senior SRE over Twilio ConversationRelay. The commander inspects a live Kubernetes deployment, explains impact in spoken language, and will not roll back or scale until the caller reads a 4-digit confirmation PIN.

The War Room UI streams transcripts, barge-in events, tool latency, cluster health, and MTTR while the call is in progress.

## Architecture

![pagecall architecture: phone, Twilio ConversationRelay, Cloudflare Worker, Durable Objects, Anthropic Claude, live k3s cluster, War Room, and SMS postmortem](docs/architecture.png)

```mermaid
flowchart LR
  Caller((On-call engineer)) -->|PSTN| Twilio[Twilio Voice]
  Twilio -->|POST /twilio/inbound| Worker[Cloudflare Worker]
  Twilio <-->|ConversationRelay WSS| Room[IncidentRoom Durable Object]
  UI[War Room UI] <-->|WS /ws/ui/:id| Room
  Room --> LLM[Streaming LLM + tools]
  LLM --> Tools[SRE tools]
  Tools -->|read / rollback / scale| K8s[Kubernetes API]
  Tools -->|optional SMS| Twilio
  Worker --> Control[ControlPlane DO]
  Worker --> Memory[CallerMemory DO]
  Control --> Sandbox[Sandbox cluster state]
  Tools -->|K8S_MODE=live| K3s[Live k3s cluster]
```

Each incident is a Durable Object. Voice sockets, War Room subscribers, transcripts, the confirmation PIN, and the MTTR clock share that object so barge-in and UI updates stay on the same low-latency path.

When `K8S_API_URL` is unset, or `K8S_MODE=sandbox`, the same tool surface runs against a stateful Kubernetes-shaped cluster stored in the control plane. That keeps local review and judge demos working before a cluster is attached.

## Repository layout

```
worker/          Cloudflare Worker, Durable Objects, ConversationRelay, tools, K8s client
web/             React 19 + Vite War Room
k8s/             Namespace, least-privilege RBAC, healthy and broken checkout-api manifests
infra/           OpenTofu module for a single-node live k3s VM
docs/            Architecture diagram
scripts/         kind/k3s setup and fault injection
```

## Security and RBAC

- Twilio webhook and ConversationRelay signatures are verified when `TWILIO_VALIDATE_SIGNATURE=true`.
- Outbound calls and incident triggers are rate limited. Optional `ALLOWED_PHONE_NUMBERS` and `TRIGGER_API_KEY` further restrict who can page a phone.
- `MAX_CALL_DURATION_SEC` caps call length in Twilio `TimeLimit` and in the incident alarm.
- Mutating tools (`rollback_deployment`, `scale_deployment`) require the incident PIN. Missing or wrong PINs are rejected and written to the guardrail log.
- The Kubernetes ServiceAccount is bound to a Role in `incident-demo` only. It can read workloads and patch `checkout-api`. It is not cluster-admin.
- Secrets stay in Wrangler secrets or `worker/.dev.vars`. They are not committed.

## Prerequisites

- Node.js 20+
- A Cloudflare account for deployment
- Twilio account with ConversationRelay enabled, plus a voice number
- Optional: OpenAI or Anthropic API key. Without a key the Worker uses a deterministic demo commander so the War Room still works.
- Optional: `kind` or `k3s` for a real cluster

## Local development

```bash
npm install
cp worker/.dev.vars.example worker/.dev.vars
npm run build -w web
npm run dev -w worker
```

In a second terminal, for UI hot reload:

```bash
npm run dev -w web
```

Open `http://127.0.0.1:5173`. The Vite server proxies `/api`, `/twilio`, and `/ws` to Wrangler on port 8787.

War Room flow without a phone:

1. Click **Inject SEV1 Fault**.
2. Use the ConversationRelay simulator to send `What's the status of checkout-api?`
3. Ask for logs, then request a rollback.
4. Read back the 4-digit PIN shown in the guardrail card.
5. Watch ready replicas move from red to green and MTTR stop.

Useful prompts for the simulator:

- `What's the status of checkout-api?`
- `Why is it crash looping?`
- `Roll back the deployment`
- `The confirmation PIN is 1234` (use the PIN on screen)
- `Barge in` while the commander is speaking

## Tests and build

```bash
npm run typecheck
npm test
npm run build
```

The Vitest suite covers ConversationRelay parsing and barge-in abort, streamed speech whitespace, PIN guardrails, Kubernetes client request/rollback behavior with mocked `fetch`, detached `fetch` invocation for Workers, Anthropic defaults (`claude-haiku-5-5` without `temperature`), caller memory across callbacks, rate limits, call-duration caps, and Twilio signature validation.

## Twilio ConversationRelay setup

1. In the Twilio Console, enable the Predictive and Generative AI/ML features required for ConversationRelay.
2. Buy or choose a voice number.
3. Set the number's Voice webhook to `POST https://<your-worker>/twilio/inbound`.
4. Set the status callback to `POST https://<your-worker>/twilio/status`.
5. Deploy the Worker on a public `https://` URL. ConversationRelay requires `wss://` for the media socket.
6. For local Twilio tests, expose Wrangler with a tunnel and set `PUBLIC_BASE_URL` to that HTTPS origin.

TwiML returned by `/twilio/inbound`:

- Deepgram Flux transcription with the Flux default silence ceiling and a 0.7 end-of-turn threshold
- Deepgram smart formatting so spoken PIN digits are written as numbers
- hints for checkout-api, CrashLoopBackOff, rollback, Kubernetes, and the confirmation PIN
- `interruptible="true"` for barge-in, with backchannel and echo filtering so short acknowledgements do not steal the turn
- DTMF detection so the PIN can be keyed in
- a short welcome greeting
- `applicationReconnect="true"`

## Cloudflare deployment

```bash
cd worker
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_PHONE_NUMBER
npx wrangler secret put OPENAI_API_KEY        # or ANTHROPIC_API_KEY
npx wrangler secret put K8S_BEARER_TOKEN      # live mode only
npx wrangler secret put TRIGGER_API_KEY       # recommended in production
```

Set non-secret vars in `worker/wrangler.toml` or the dashboard:

- `PUBLIC_BASE_URL`
- `K8S_MODE` (`sandbox` or `live`)
- `K8S_API_URL`
- `K8S_NAMESPACE` (default `incident-demo`)
- `TWILIO_VALIDATE_SIGNATURE=true` in production
- `MAX_CALL_DURATION_SEC`
- `POSTMORTEM_SMS_ENABLED`

Then:

```bash
npm run build
cd worker
npx wrangler deploy
```

The Worker serves the War Room from `web/dist` and owns `/api`, `/twilio`, and `/ws`.

## Real Kubernetes quickstart

Local kind or an existing kubeconfig:

```bash
chmod +x scripts/*.sh
./scripts/setup-kind.sh
./scripts/fault-inject.sh
```

A single-node k3s VM can be prepared with the OpenTofu module in [`infra/`](infra/README.md). DigitalOcean is the default provider; AWS EC2 is optional. Do not apply until you are ready to create a billable VM. Supply the provider token through the environment (`DIGITALOCEAN_TOKEN`, or AWS access keys). Keep SSH keys, `terraform.tfvars`, and the ServiceAccount token out of git.

`setup-kind.sh` creates a `kind` cluster when `kind` is installed, otherwise it uses the current kubectl context. It applies:

- `k8s/namespace.yaml`
- `k8s/rbac.yaml`
- `k8s/checkout-api-v1.yaml`

If a live cluster was created earlier, re-apply `k8s/checkout-api-v1.yaml` so the readiness probe uses a 3 second timeout and checkout-api uses the smaller CPU and memory requests. That does not require reprovisioning the VM. The Worker reset path also writes the same probe and resource settings.

On a 1 GB k3s VM, disable unused k3s add-ons if they are still running:

```bash
# on the VM, without replacing the droplet
sudo mkdir -p /etc/rancher/k3s/config.yaml.d
printf '%s\n' 'disable:' '  - metrics-server' '  - local-storage' | sudo tee /etc/rancher/k3s/config.yaml
sudo systemctl restart k3s
```

Do not re-apply the OpenTofu module just to change those add-ons. A new apply can recreate the VM.

`fault-inject.sh` applies `k8s/checkout-api-v2-broken.yaml`, which starts a bad rollout. Pods crash because `CHECKOUT_DB_DSN` is missing.

Point the Worker at the cluster:

```bash
K8S_MODE=live
K8S_API_URL=https://kubernetes.example
K8S_BEARER_TOKEN=...
K8S_NAMESPACE=incident-demo
```

Store `K8S_BEARER_TOKEN` with `npx wrangler secret put K8S_BEARER_TOKEN`. Leave `K8S_MODE=sandbox` until the live API is reachable.

The Kubernetes API must be reachable from Cloudflare over HTTPS with a certificate the Worker can trust. The OpenTofu module publishes that endpoint on `api_hostname`. A local kind API needs a TLS tunnel.

Live rollback patches the Deployment pod template to the previous ReplicaSet revision and strips `pod-template-hash`. Scale uses the `deployments/scale` subresource.

## Voice tools

| Tool | Mutating | Behavior |
| --- | --- | --- |
| `get_cluster_health` | no | Ready/desired replicas, pod phases, restarts, warning events |
| `inspect_recent_deploys` | no | ReplicaSet revisions, images, timestamps, change causes |
| `read_error_logs` | no | Speech-safe summary of recent error lines |
| `rollback_deployment` | yes, PIN | Restore the previous ReplicaSet template |
| `scale_deployment` | yes, PIN | Change replica count |
| `escalate_to_human` | no | Records a War Room handoff after a clear caller request. No human is paged or called. |
| `log_postmortem` / `send_postmortem_sms` | no | Logs the summary in the War Room. The SMS tool name is used only when `POSTMORTEM_SMS_ENABLED=true`. |

Caller memory is keyed by phone number. A callback about `checkout-api` loads the previous incident summary before the commander speaks.

## Configuration reference

See [`.env.example`](.env.example) and [`worker/.dev.vars.example`](worker/.dev.vars.example).

| Variable | Purpose |
| --- | --- |
| `PUBLIC_BASE_URL` | Public HTTPS origin used in TwiML and Twilio callbacks |
| `TWILIO_*` | Account SID, auth token, caller ID |
| `TWILIO_VALIDATE_SIGNATURE` | Enforce `X-Twilio-Signature` |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Streaming tool-calling LLM |
| `LLM_PROVIDER` | `auto`, `openai`, `anthropic`, or `demo` |
| `K8S_MODE` | `live` or `sandbox` |
| `K8S_API_URL` / `K8S_BEARER_TOKEN` | Live cluster access |
| `MAX_CALL_DURATION_SEC` | Abuse and runaway-call cap |
| `ALLOWED_PHONE_NUMBERS` | Optional outbound allowlist |
| `RATE_LIMIT_TRIGGER_PER_HOUR` / `RATE_LIMIT_CALLS_PER_HOUR` | Abuse caps |
| `POSTMORTEM_SMS_ENABLED` | Send a short SMS after recovery; when false, the War Room still stores the summary |
| `TRIGGER_API_KEY` | Protect trigger/inject/reset endpoints |

## License

MIT. See [LICENSE](LICENSE).

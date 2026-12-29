# pagecall live k3s cluster

This OpenTofu module prepares a single-node k3s VM for pagecall live mode. It does not run until you apply it. The default Worker path stays `K8S_MODE=sandbox`.

DigitalOcean is the default provider. Set `cloud_provider = "aws"` to use EC2 instead.

## What you must supply

Keep every secret in the environment or in an untracked `terraform.tfvars`. Do not commit tokens, kubeconfigs, or private keys.

| Input | Where it lives | Purpose |
| --- | --- | --- |
| `DIGITALOCEAN_TOKEN` | environment | DigitalOcean API token. Required when `cloud_provider=digitalocean`. |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | environment | AWS credentials. Required when `cloud_provider=aws`. |
| `ssh_public_key` | `terraform.tfvars` | Public key installed on the VM. |
| `ssh_allowed_cidr` | `terraform.tfvars` | Your operator IP, for example `203.0.113.10/32`. SSH is closed to the rest of the internet. |
| `api_hostname` | `terraform.tfvars` | DNS name the Worker will call, for example `k8s.pagecall.example`. |
| `letsencrypt_email` | `terraform.tfvars` | Contact email for the HTTPS certificate. |

The module creates one small VM, installs k3s, applies:

- `k8s/namespace.yaml`
- `k8s/rbac.yaml`
- `k8s/checkout-api-v1.yaml`

The Kubernetes API stays on localhost:6443. Caddy terminates public HTTPS on `api_hostname` with a Let's Encrypt certificate so the Cloudflare Worker can verify TLS. Port 6443 is not opened on the firewall. The Worker still authenticates with the `pagecall` ServiceAccount token.

On an existing 1 GB VM, disable `metrics-server` and `local-storage` in the k3s config and restart k3s. Do not re-apply this module just for that change, because a new apply can recreate the droplet.

## Apply later

These commands create billable cloud resources. Skip them until you are ready.

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars
# edit terraform.tfvars with your SSH key, CIDR, hostname, and email

export DIGITALOCEAN_TOKEN=...   # default provider
# export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # if cloud_provider=aws

tofu init
tofu plan
tofu apply
```

After apply:

1. Create a DNS `A` record for `api_hostname` that points at `tofu output -raw public_ip`.
2. Wait for Caddy to issue the certificate. cloud-init logs are in `/var/log/cloud-init-output.log`.
3. Read the ServiceAccount token over SSH. Do not paste it into git:

```bash
$(tofu output -raw ssh_command) 'sudo cat /root/pagecall-k8s.token'
```

## Switch the Worker to live mode

Sandbox remains the default. Live mode talks to the cluster above.

```bash
npx wrangler secret put K8S_BEARER_TOKEN
```

Set these non-secret vars in `worker/wrangler.toml` or the Cloudflare dashboard:

```bash
K8S_MODE=live
K8S_API_URL=https://k8s.pagecall.example
K8S_NAMESPACE=incident-demo
K8S_DEPLOYMENT=checkout-api
```

`K8S_API_URL` must match `tofu output -raw k8s_api_url`. Redeploy the Worker after changing vars.

To inject the demo fault on the live cluster:

```bash
ssh ... 'sudo k3s kubectl apply -f /opt/pagecall/k8s/checkout-api-v2-broken.yaml'
```

Destroy the VM when the live test is finished:

```bash
tofu destroy
```

output "cloud_provider" {
  description = "Provider selected for this cluster."
  value       = var.cloud_provider
}

output "public_ip" {
  description = "Public IPv4 address of the k3s VM. Point api_hostname at this address."
  value = (
    var.cloud_provider == "digitalocean"
    ? digitalocean_droplet.k3s[0].ipv4_address
    : aws_eip.k3s[0].public_ip
  )
}

output "api_hostname" {
  description = "DNS name that must resolve to public_ip before Caddy can issue a certificate."
  value       = var.api_hostname
}

output "k8s_api_url" {
  description = "HTTPS URL for the Worker K8S_API_URL setting."
  value       = "https://${var.api_hostname}"
}

output "ssh_command" {
  description = "SSH command for retrieving the pagecall ServiceAccount token after bootstrap."
  value = (
    var.cloud_provider == "digitalocean"
    ? "ssh root@${digitalocean_droplet.k3s[0].ipv4_address}"
    : "ssh ubuntu@${aws_eip.k3s[0].public_ip}"
  )
}

output "token_command" {
  description = "Remote command that prints the live-mode bearer token. Do not commit the result."
  value       = "sudo cat /root/pagecall-k8s.token"
}

output "worker_live_mode" {
  description = "Non-secret Worker settings for live Kubernetes mode. Put the token in a Wrangler secret."
  value = {
    K8S_MODE       = "live"
    K8S_API_URL    = "https://${var.api_hostname}"
    K8S_NAMESPACE  = "incident-demo"
    K8S_DEPLOYMENT = "checkout-api"
  }
}

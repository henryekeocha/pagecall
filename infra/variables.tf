variable "cloud_provider" {
  description = "Cloud that hosts the single-node k3s VM. DigitalOcean is the default."
  type        = string
  default     = "digitalocean"

  validation {
    condition     = contains(["digitalocean", "aws"], var.cloud_provider)
    error_message = "cloud_provider must be digitalocean or aws."
  }
}

variable "name" {
  description = "Name prefix for the VM, firewall, and SSH key."
  type        = string
  default     = "pagecall-k3s"
}

variable "ssh_public_key" {
  description = "SSH public key installed on the VM. Keep the private key off the repo."
  type        = string
}

variable "ssh_allowed_cidr" {
  description = "CIDR allowed to SSH to the VM. Use your current public IP, for example 203.0.113.10/32."
  type        = string
}

variable "api_hostname" {
  description = "Public DNS name for the Kubernetes API HTTPS endpoint that the Cloudflare Worker will call."
  type        = string
}

variable "letsencrypt_email" {
  description = "Email address Caddy uses for Let's Encrypt registration."
  type        = string
}

variable "digitalocean_region" {
  description = "DigitalOcean region slug."
  type        = string
  default     = "nyc3"
}

variable "digitalocean_size" {
  description = "DigitalOcean droplet size. s-1vcpu-2gb is enough for single-node k3s."
  type        = string
  default     = "s-1vcpu-2gb"
}

variable "aws_region" {
  description = "AWS region used when cloud_provider is aws."
  type        = string
  default     = "us-east-1"
}

variable "aws_instance_type" {
  description = "EC2 instance type used when cloud_provider is aws."
  type        = string
  default     = "t3.small"
}

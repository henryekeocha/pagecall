resource "digitalocean_ssh_key" "pagecall" {
  count      = var.cloud_provider == "digitalocean" ? 1 : 0
  name       = "${var.name}-ssh"
  public_key = var.ssh_public_key
}

resource "digitalocean_droplet" "k3s" {
  count     = var.cloud_provider == "digitalocean" ? 1 : 0
  name      = var.name
  region    = var.digitalocean_region
  size      = var.digitalocean_size
  image     = "ubuntu-24-04-x64"
  ssh_keys  = [digitalocean_ssh_key.pagecall[0].fingerprint]
  user_data = local.user_data
  tags      = ["pagecall", "k3s"]
}

resource "digitalocean_firewall" "k3s" {
  count       = var.cloud_provider == "digitalocean" ? 1 : 0
  name        = "${var.name}-fw"
  droplet_ids = [digitalocean_droplet.k3s[0].id]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = [var.ssh_allowed_cidr]
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "80"
    source_addresses = ["0.0.0.0/0", "::/0"]
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

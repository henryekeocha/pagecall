locals {
  k8s_dir = "${path.module}/../k8s"

  manifests = {
    "namespace.yaml"              = file("${local.k8s_dir}/namespace.yaml")
    "rbac.yaml"                   = file("${local.k8s_dir}/rbac.yaml")
    "checkout-api-v1.yaml"        = file("${local.k8s_dir}/checkout-api-v1.yaml")
    "checkout-api-v2-broken.yaml" = file("${local.k8s_dir}/checkout-api-v2-broken.yaml")
  }

  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    api_hostname      = var.api_hostname
    letsencrypt_email = var.letsencrypt_email
    manifests         = local.manifests
    bootstrap_script = templatefile("${path.module}/bootstrap.sh.tftpl", {
      api_hostname      = var.api_hostname
      letsencrypt_email = var.letsencrypt_email
    })
  })
}

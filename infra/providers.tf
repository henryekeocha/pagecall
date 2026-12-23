provider "digitalocean" {
  # Token comes from DIGITALOCEAN_TOKEN. A placeholder keeps AWS plans from requiring a unused token.
  token = var.cloud_provider == "digitalocean" ? null : "unused"
}

provider "aws" {
  region                      = var.aws_region
  skip_credentials_validation = var.cloud_provider != "aws"
  skip_requesting_account_id  = var.cloud_provider != "aws"
  skip_metadata_api_check     = var.cloud_provider != "aws"
}

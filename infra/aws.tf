data "aws_ami" "ubuntu" {
  count       = var.cloud_provider == "aws" ? 1 : 0
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

data "aws_vpc" "default" {
  count   = var.cloud_provider == "aws" ? 1 : 0
  default = true
}

resource "aws_key_pair" "pagecall" {
  count      = var.cloud_provider == "aws" ? 1 : 0
  key_name   = "${var.name}-ssh"
  public_key = var.ssh_public_key
}

resource "aws_security_group" "k3s" {
  count       = var.cloud_provider == "aws" ? 1 : 0
  name        = "${var.name}-sg"
  description = "pagecall k3s: SSH from the operator CIDR, HTTPS API for the Worker"
  vpc_id      = data.aws_vpc.default[0].id

  ingress {
    description = "SSH from the operator CIDR"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [var.ssh_allowed_cidr]
  }

  ingress {
    description      = "ACME HTTP-01 and HTTPS redirect"
    from_port        = 80
    to_port          = 80
    protocol         = "tcp"
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = ["::/0"]
  }

  ingress {
    description      = "Public HTTPS Kubernetes API for the Cloudflare Worker"
    from_port        = 443
    to_port          = 443
    protocol         = "tcp"
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = ["::/0"]
  }

  egress {
    from_port        = 0
    to_port          = 0
    protocol         = "-1"
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = ["::/0"]
  }

  tags = {
    Name = "${var.name}-sg"
  }
}

resource "aws_instance" "k3s" {
  count                       = var.cloud_provider == "aws" ? 1 : 0
  ami                         = data.aws_ami.ubuntu[0].id
  instance_type               = var.aws_instance_type
  key_name                    = aws_key_pair.pagecall[0].key_name
  vpc_security_group_ids      = [aws_security_group.k3s[0].id]
  user_data                   = local.user_data
  user_data_replace_on_change = true

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_size = 20
    volume_type = "gp3"
  }

  tags = {
    Name = var.name
  }
}

resource "aws_eip" "k3s" {
  count    = var.cloud_provider == "aws" ? 1 : 0
  domain   = "vpc"
  instance = aws_instance.k3s[0].id

  tags = {
    Name = "${var.name}-eip"
  }
}

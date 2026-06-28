#!/usr/bin/env bash
# Run this once in your WSL2 terminal: bash install-docker.sh
set -e

echo "==> Removing old Docker packages..."
sudo apt-get remove -y docker docker-engine docker.io containerd runc 2>/dev/null || true

echo "==> Installing prerequisites..."
sudo apt-get update -qq
sudo apt-get install -y ca-certificates curl gnupg

echo "==> Adding Docker GPG key and repo..."
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
  https://download.docker.com/linux/ubuntu \
  $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

echo "==> Installing Docker Engine..."
sudo apt-get update -qq
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

echo "==> Adding $USER to docker group (no sudo needed after re-login)..."
sudo usermod -aG docker "$USER"

echo "==> Starting Docker daemon..."
sudo service docker start

echo ""
echo "Docker installed successfully!"
echo "  Test it: docker run --rm hello-world"
echo ""
echo "Then start Mailpit:"
echo "  cd $(dirname "$(realpath "$0")")"
echo "  docker compose up -d"
echo ""
echo "  Mailpit web UI: http://localhost:8025"

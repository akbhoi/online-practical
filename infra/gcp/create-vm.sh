#!/usr/bin/env bash
# Creates the GCP VM for the Practical console (MySQL and Java).
# Run from Cloud Shell or any machine with gcloud logged in:
#   PROJECT_ID=my-project ./infra/gcp/create-vm.sh
#
# The VM gets NO inbound firewall rules besides SSH through Identity-Aware
# Proxy. MySQL does not listen on TCP at all, and the query gateway is reached
# only through the outbound Cloudflare Tunnel.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your GCP project id}"
REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-asia-south1-a}"
VM_NAME="${VM_NAME:-mysql-console}"
MACHINE_TYPE="${MACHINE_TYPE:-e2-small}"
DISK_SIZE_GB="${DISK_SIZE_GB:-20}"
NETWORK="${NETWORK:-default}"

echo "Project ${PROJECT_ID}, zone ${ZONE}, VM ${VM_NAME} (${MACHINE_TYPE}, ${DISK_SIZE_GB} GB)"

gcloud config set project "${PROJECT_ID}" >/dev/null
gcloud services enable compute.googleapis.com iap.googleapis.com

# SSH only from Google's IAP range (gcloud compute ssh --tunnel-through-iap).
if ! gcloud compute firewall-rules describe allow-iap-ssh-mysql-console >/dev/null 2>&1; then
  gcloud compute firewall-rules create allow-iap-ssh-mysql-console \
    --network="${NETWORK}" \
    --direction=INGRESS \
    --action=ALLOW \
    --rules=tcp:22 \
    --source-ranges=35.235.240.0/20 \
    --target-tags=mysql-console
fi

if gcloud compute instances describe "${VM_NAME}" --zone "${ZONE}" >/dev/null 2>&1; then
  echo "VM ${VM_NAME} already exists; not creating it again."
else
  gcloud compute instances create "${VM_NAME}" \
    --zone="${ZONE}" \
    --machine-type="${MACHINE_TYPE}" \
    --image-family=ubuntu-2404-lts-amd64 \
    --image-project=ubuntu-os-cloud \
    --boot-disk-size="${DISK_SIZE_GB}GB" \
    --boot-disk-type=pd-balanced \
    --tags=mysql-console \
    --shielded-secure-boot \
    --shielded-vtpm \
    --shielded-integrity-monitoring \
    --metadata=enable-oslogin=TRUE
fi

# Daily disk snapshots, kept for 7 days, so a bad night never loses student work.
if ! gcloud compute resource-policies describe mysql-console-daily --region "${REGION}" >/dev/null 2>&1; then
  gcloud compute resource-policies create snapshot-schedule mysql-console-daily \
    --region="${REGION}" \
    --daily-schedule \
    --start-time=20:30 \
    --max-retention-days=7 \
    --on-source-disk-delete=keep-auto-snapshots
fi
attached="$(gcloud compute disks describe "${VM_NAME}" --zone "${ZONE}" --format='value(resourcePolicies)')"
if [[ "${attached}" != *mysql-console-daily* ]]; then
  gcloud compute disks add-resource-policies "${VM_NAME}" \
    --zone="${ZONE}" \
    --resource-policies=mysql-console-daily
fi

cat <<EOF

VM is ready. Next:
  1. Copy the repository to the VM:
       gcloud compute ssh --tunnel-through-iap --zone ${ZONE} ${VM_NAME} --command 'mkdir -p ~/mysql-online'
       gcloud compute scp --tunnel-through-iap --zone ${ZONE} --recurse ./gateway ./java-runner ./infra ${VM_NAME}:~/mysql-online/
  2. SSH in and run the provisioning script:
       gcloud compute ssh --tunnel-through-iap --zone ${ZONE} ${VM_NAME}
       sudo bash ~/mysql-online/infra/vm/provision.sh
EOF

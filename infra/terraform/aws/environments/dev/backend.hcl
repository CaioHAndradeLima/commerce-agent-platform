# Copy bucket from bootstrap output `state_bucket`. Locking uses S3-native lockfiles (Terraform >= 1.10).
bucket       = "commerce-agent-platform-tfstate-ACCOUNT_ID"
key          = "dev/terraform.tfstate"
region       = "us-east-1"
encrypt      = true
use_lockfile = true

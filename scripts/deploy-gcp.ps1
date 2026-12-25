<#
.SYNOPSIS
    Automated, idempotent deployment and update script for Real Estates Watcher
    and its standalone Web Dashboard on Google Cloud (Artifact Registry + Compute Engine).

.DESCRIPTION
    Performs first-time setup AND subsequent updates with minimal manual steps:
      1. Enables required GCP APIs (Artifact Registry, Compute Engine, Cloud Logging).
      2. Creates the Artifact Registry Docker repo (if missing).
      3. Authenticates Podman/Docker, builds linux/amd64 image (:<version> + :latest), and pushes.
      4. Creates the Debian 13 Compute Engine VM (if missing) with e2-small + cloud-platform scope.
      5. Ensures an ed25519 SSH key exists locally and registers it on the VM under a safe username.
      6. Bootstraps Docker CE + Compose V2 on the VM, prepares UID 10042 volumes, writes docker-compose.yml & .env.
      7. Pulls the image, starts/recreates the container, prunes dangling images, and prints status.

.EXAMPLE
    # First-time full setup (interactive prompts for Project ID & dashboard password)
    .\scripts\deploy-gcp.ps1

.EXAMPLE
    # Subsequent update (skip API/VM/repo checks, rebuild & deploy current .csproj version)
    .\scripts\deploy-gcp.ps1 -ProjectId my-project -Zone europe-west3-b -UpdateOnly

.EXAMPLE
    # Deploy and immediately open the SSH tunnel to http://localhost:8080
    .\scripts\deploy-gcp.ps1 -ProjectId my-project -Zone europe-west3-b -OpenTunnel
#>

[CmdletBinding()]
param(
    [string]$ProjectId = "",
    [string]$Region = "europe-west3",
    [string]$Zone = "europe-west3-b",
    [string]$VmName = "rew-machine",
    [string]$RepoName = "real-estates-watcher",
    [string]$MachineType = "e2-small",
    [string]$ImageFamily = "debian-13",
    [string]$SshUser = "martin",
    [string]$SshKeyPath = "$env:USERPROFILE\.ssh\rew_ed25519",
    [string]$DashboardUser = "admin",
    [Security.SecureString]$DashboardPassword = $null,
    [string]$Version = "",
    [ValidateSet("auto", "podman", "docker")]
    [string]$Engine = "auto",
    [switch]$UpdateOnly,
    [switch]$SkipBuild,
    [switch]$SkipPush,
    [switch]$OpenTunnel
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Step([string]$Message) {
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Assert-LastExitCode([string]$Action) {
    if ($LASTEXITCODE -ne 0) {
        throw "$Action failed (exit code $LASTEXITCODE)."
    }
}

function ConvertTo-PlainText([Security.SecureString]$Secure) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringAuto($ptr)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}

function Invoke-RemoteBash {
    param(
        [string]$KeyPath,
        [string]$User,
        [string]$HostIp,
        [string]$Script
    )
    # Normalize to LF and strip CR remotely so bash never hits CRLF syntax errors
    $lfScript = $Script -replace "`r`n", "`n" -replace "`r", "`n"
    $lfScript | & ssh -i $KeyPath -o StrictHostKeyChecking=accept-new -o BatchMode=yes "$User@$HostIp" "tr -d '\r' | bash -s"
    Assert-LastExitCode "Remote command execution on $User@$HostIp"
}

# Resolve repository root relative to this script
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Push-Location $RepoRoot

try {
    # --- Pre-flight validation ---
    Write-Step "Checking prerequisites"

    if (-not (Get-Command gcloud -ErrorAction SilentlyContinue)) {
        throw "gcloud CLI is not installed or not in PATH. Install it from https://cloud.google.com/sdk/docs/install"
    }

    $ReservedUsers = @("mail", "root", "daemon", "bin", "sys", "nobody", "www-data", "sshd", "messagebus")
    if ($ReservedUsers -contains $SshUser.ToLowerInvariant()) {
        throw "SSH username '$SshUser' conflicts with a built-in Debian system account. Pass -SshUser with a regular name (e.g. -SshUser martin)."
    }

    if ($Engine -eq "auto") {
        if (Get-Command podman -ErrorAction SilentlyContinue) {
            $Engine = "podman"
        }
        elseif (Get-Command docker -ErrorAction SilentlyContinue) {
            $Engine = "docker"
        }
        else {
            throw "Neither podman nor docker was found in PATH."
        }
    }
    elseif (-not (Get-Command $Engine -ErrorAction SilentlyContinue)) {
        throw "Selected container engine '$Engine' is not in PATH."
    }

    if (-not $ProjectId) {
        $detectedProject = (& gcloud config get-value project 2>$null | Out-String).Trim()
        if ($detectedProject -and $detectedProject -ne "(unset)") {
            $answer = Read-Host "Use active gcloud project '$detectedProject'? [Y/n]"
            if (-not $answer -or $answer -match '^[Yy]') {
                $ProjectId = $detectedProject
            }
        }
        if (-not $ProjectId) {
            $ProjectId = (Read-Host "Enter your GCP Project ID").Trim()
        }
    }
    if (-not $ProjectId) {
        throw "ProjectId is required."
    }

    if (-not $Version) {
        $csprojPath = Join-Path $RepoRoot "RealEstatesWatcher.UI.Console\RealEstatesWatcher.UI.Console.csproj"
        if (Test-Path $csprojPath) {
            [xml]$csproj = Get-Content $csprojPath -Raw
            $verNode = $csproj.Project.PropertyGroup.Version | Select-Object -First 1
            if ($verNode) {
                $Version = ([string]$verNode).Trim()
            }
        }
    }
    if (-not $Version) {
        $Version = "latest"
    }

    $RegistryHost = "$Region-docker.pkg.dev"
    $BaseImage = "$RegistryHost/$ProjectId/$RepoName/watcher"
    $VersionedImage = "${BaseImage}:${Version}"
    $LatestImage = "${BaseImage}:latest"

    Write-Host "  Project   : $ProjectId"
    Write-Host "  Zone      : $Zone (Region: $Region)"
    Write-Host "  VM        : $VmName ($MachineType, $ImageFamily)"
    Write-Host "  SSH User  : $SshUser"
    Write-Host "  Engine    : $Engine"
    Write-Host "  Image     : $VersionedImage (+ :latest)"

    & gcloud config set project $ProjectId --quiet
    Assert-LastExitCode "Setting gcloud project"

    if (-not $UpdateOnly) {
        Write-Step "Enabling required GCP APIs"
        & gcloud services enable artifactregistry.googleapis.com compute.googleapis.com logging.googleapis.com --project $ProjectId
        Assert-LastExitCode "Enabling GCP APIs"

        Write-Step "Ensuring Artifact Registry repository '$RepoName' exists"
        & gcloud artifacts repositories describe $RepoName --location $Region --project $ProjectId *> $null
        if ($LASTEXITCODE -ne 0) {
            & gcloud artifacts repositories create $RepoName `
                --repository-format=docker `
                --location=$Region `
                --project=$ProjectId `
                --description="Real Estates Watcher container images"
            Assert-LastExitCode "Creating Artifact Registry repository"
        }
        else {
            Write-Host "  Repository '$RepoName' already exists." -ForegroundColor DarkGray
        }
    }

    # --- Build & Push ---
    if (-not $SkipPush) {
        Write-Step "Authenticating $Engine with $RegistryHost"
        if ($Engine -eq "podman") {
            $token = (& gcloud auth print-access-token | Out-String).Trim()
            Assert-LastExitCode "Getting gcloud access token"
            $token | & podman login -u oauth2accesstoken --password-stdin $RegistryHost
            Assert-LastExitCode "Podman login to Artifact Registry"
            $token = $null
        }
        else {
            & gcloud auth configure-docker $RegistryHost --quiet
            Assert-LastExitCode "Configuring Docker credential helper"
        }
    }

    if (-not $SkipBuild) {
        Write-Step "Building image ($VersionedImage & :latest)"
        & $Engine build --platform linux/amd64 -t $LatestImage -t $VersionedImage .
        Assert-LastExitCode "Building container image"
    }

    if (-not $SkipPush) {
        Write-Step "Pushing image tags to Artifact Registry"
        & $Engine push $VersionedImage
        Assert-LastExitCode "Pushing $VersionedImage"
        & $Engine push $LatestImage
        Assert-LastExitCode "Pushing $LatestImage"
    }

    # --- Compute Engine VM ---
    Write-Step "Checking Compute Engine VM '$VmName' in $Zone"
    $vmInfoRaw = & gcloud compute instances describe $VmName --zone $Zone --project $ProjectId --format json 2>$null
    $vmExists = ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace(($vmInfoRaw | Out-String)))

    if (-not $vmExists) {
        if ($UpdateOnly) {
            throw "VM '$VmName' not found in zone '$Zone'. Run without -UpdateOnly to create it."
        }
        Write-Step "Creating VM '$VmName' ($MachineType, $ImageFamily)"
        & gcloud compute instances create $VmName `
            --project=$ProjectId `
            --zone=$Zone `
            --machine-type=$MachineType `
            --boot-disk-size=20GB `
            --boot-disk-type=pd-balanced `
            --image-family=$ImageFamily `
            --image-project=debian-cloud `
            --scopes=cloud-platform `
            --tags=rew-dashboard
        Assert-LastExitCode "Creating Compute Engine VM"
        $vmInfoRaw = & gcloud compute instances describe $VmName --zone $Zone --project $ProjectId --format json
        Assert-LastExitCode "Describing newly created VM"
    }
    else {
        Write-Host "  VM '$VmName' already exists." -ForegroundColor DarkGray
    }

    $vmInfo = ($vmInfoRaw | Out-String) | ConvertFrom-Json
    $ExternalIp = $vmInfo.networkInterfaces[0].accessConfigs[0].natIP
    if (-not $ExternalIp) {
        throw "VM '$VmName' does not have an external IP address."
    }
    Write-Host "  External IP: $ExternalIp"

    # --- Local ed25519 SSH key & VM metadata ---
    Write-Step "Ensuring ed25519 SSH key for user '$SshUser'"
    $sshDir = Split-Path -Parent $SshKeyPath
    if (-not (Test-Path $sshDir)) {
        New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
    }
    $pubKeyPath = "$SshKeyPath.pub"
    if (-not (Test-Path $SshKeyPath) -or -not (Test-Path $pubKeyPath)) {
        Write-Host "  Generating $SshKeyPath ..."
        & ssh-keygen -t ed25519 -f $SshKeyPath -C $SshUser -N '""'
        Assert-LastExitCode "Generating SSH key"
    }

    $pubKey = (Get-Content $pubKeyPath -Raw).Trim()
    $keyLine = "${SshUser}:${pubKey}"

    $existingSshKeys = ""
    if ($vmInfo.metadata -and $vmInfo.metadata.PSObject.Properties["items"] -and $vmInfo.metadata.items) {
        $entry = $vmInfo.metadata.items | Where-Object { $_.key -eq "ssh-keys" } | Select-Object -First 1
        if ($entry) {
            $existingSshKeys = [string]$entry.value
        }
    }

    $keyBody = ($pubKey -split '\s+')[1]
    if (-not ($existingSshKeys -match [regex]::Escape($keyBody) -and $existingSshKeys -match "(?m)^$([regex]::Escape($SshUser)):")) {
        $mergedKeys = if ($existingSshKeys.Trim()) {
            ($existingSshKeys.TrimEnd() + "`n" + $keyLine)
        }
        else {
            $keyLine
        }
        $tmpKeysFile = Join-Path ([System.IO.Path]::GetTempPath()) ("rew-ssh-keys-" + [guid]::NewGuid().ToString("N") + ".txt")
        try {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($tmpKeysFile, ($mergedKeys -replace "`r`n", "`n"), $utf8NoBom)
            & gcloud compute instances add-metadata $VmName `
                --project=$ProjectId `
                --zone=$Zone `
                --metadata-from-file="ssh-keys=$tmpKeysFile"
            Assert-LastExitCode "Adding SSH key metadata to VM"
        }
        finally {
            if (Test-Path $tmpKeysFile) {
                Remove-Item $tmpKeysFile -Force -ErrorAction SilentlyContinue
            }
        }
    }
    else {
        Write-Host "  SSH key for '$SshUser' already registered on VM." -ForegroundColor DarkGray
    }

    # --- Wait for SSH connectivity ---
    Write-Step "Waiting for SSH access ($SshUser@$ExternalIp)"
    $sshReady = $false
    for ($attempt = 1; $attempt -le 18; $attempt++) {
        & ssh -i $SshKeyPath -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=5 "$SshUser@$ExternalIp" "echo ok" *> $null
        if ($LASTEXITCODE -eq 0) {
            $sshReady = $true
            break
        }
        Write-Host "  Waiting for guest-agent / SSH key propagation ($attempt/18)..." -ForegroundColor DarkGray
        Start-Sleep -Seconds 5
    }
    if (-not $sshReady) {
        throw "Could not connect via SSH to $SshUser@$ExternalIp after 90 seconds."
    }

    # --- Remote bootstrap & compose deployment ---
    Write-Step "Configuring Docker, volumes, and deploying container on $VmName"

    # Determine whether remote .env already exists (avoid prompting for password on updates)
    $envExistsOutput = (& ssh -i $SshKeyPath -o BatchMode=yes "$SshUser@$ExternalIp" "test -f ~/rew/.env && echo YES || echo NO" | Out-String).Trim()
    $remoteEnvExists = ($envExistsOutput -eq "YES")

    $plainDashboardPassword = $null
    if ($DashboardPassword) {
        $plainDashboardPassword = ConvertTo-PlainText $DashboardPassword
    }
    elseif (-not $remoteEnvExists) {
        $prompted = Read-Host "Set DASHBOARD_PASSWORD for user '$DashboardUser' (leave blank to disable auth)" -AsSecureString
        $plainDashboardPassword = ConvertTo-PlainText $prompted
    }

    $composeContent = @"
services:
  watcher:
    image: ${BaseImage}:`${IMAGE_TAG:-latest}
    container_name: real-estates-watcher
    restart: unless-stopped
    init: true
    shm_size: "1gb"
    security_opt:
      - seccomp=unconfined
    entrypoint: ["node", "/app/dashboard/server.js"]
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      PORT: "8080"
      WATCHER_BIN: "/app/RealEstatesWatcher.UI.Console"
      WATCHER_CWD: "/app"
      INSTANCES_DIR: "/app/instances"
      DASHBOARD_DATA_DIR: "/app/dashboard-data"
      DASHBOARD_USER: "`${DASHBOARD_USER:-}"
      DASHBOARD_PASSWORD: "`${DASHBOARD_PASSWORD:-}"
    volumes:
      - ./instances:/app/instances
      - ./dashboard-data:/app/dashboard-data
      - ./cookies.json:/app/scraper/cookies.json
      - ./data:/app/data
      - ./output:/app/output
"@

    $bootstrapScript = @"
set -euo pipefail

# 1. Install Docker Engine & Compose V2 if missing
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "[remote] Installing Docker Engine and Compose V2..."
  sudo apt-get update -qq
  sudo apt-get install -y -qq ca-certificates curl
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=`$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian `$(. /etc/os-release && echo "`$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
  sudo apt-get update -qq
  sudo apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo usermod -aG docker "`$USER" || true
fi

# 2. Configure Artifact Registry auth for docker (root used when running via sudo)
sudo gcloud auth configure-docker "$RegistryHost" --quiet >/dev/null 2>&1 || true
gcloud auth configure-docker "$RegistryHost" --quiet >/dev/null 2>&1 || true

# 3. Create persistent directories with UID 10042 ownership
mkdir -p ~/rew/instances ~/rew/dashboard-data ~/rew/data ~/rew/output
if [ ! -f ~/rew/cookies.json ]; then
  echo "[]" > ~/rew/cookies.json
fi
sudo chown -R 10042:10042 ~/rew/instances ~/rew/dashboard-data ~/rew/data ~/rew/output ~/rew/cookies.json

# 4. Write docker-compose.yml (always keeps image/ports/env template up to date)
cat > ~/rew/docker-compose.yml <<'REW_COMPOSE_EOF'
$composeContent
REW_COMPOSE_EOF

# 5. Pull and start/update container
cd ~/rew
sudo docker compose pull
sudo docker compose up -d
sudo docker image prune -f >/dev/null 2>&1 || true
echo "[remote] Container status:"
sudo docker ps --filter name=real-estates-watcher --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
"@

    # Write/update ~/rew/.env securely over stdin (never placed in command-line args)
    if ($null -ne $plainDashboardPassword) {
        $effectiveUser = if ($plainDashboardPassword) { $DashboardUser } else { "" }
        $envPayload = "IMAGE_TAG=$Version`nDASHBOARD_USER=$effectiveUser`nDASHBOARD_PASSWORD=$plainDashboardPassword`n"
        $envPayload | & ssh -i $SshKeyPath -o BatchMode=yes "$SshUser@$ExternalIp" "mkdir -p ~/rew && umask 077 && tr -d '\r' > ~/rew/.env"
        Assert-LastExitCode "Writing remote ~/rew/.env"
        $plainDashboardPassword = $null
        $envPayload = $null
    }
    else {
        # Update only IMAGE_TAG while keeping existing DASHBOARD_USER/DASHBOARD_PASSWORD untouched
        $updateTagScript = @"
set -euo pipefail
touch ~/rew/.env
chmod 600 ~/rew/.env
if grep -q '^IMAGE_TAG=' ~/rew/.env; then
  sed -i 's/^IMAGE_TAG=.*/IMAGE_TAG=$Version/' ~/rew/.env
else
  printf '\nIMAGE_TAG=%s\n' '$Version' >> ~/rew/.env
fi
"@
        Invoke-RemoteBash -KeyPath $SshKeyPath -User $SshUser -HostIp $ExternalIp -Script $updateTagScript
    }

    Invoke-RemoteBash -KeyPath $SshKeyPath -User $SshUser -HostIp $ExternalIp -Script $bootstrapScript

    $tunnelCmd = "ssh -i `"$SshKeyPath`" -L 8080:127.0.0.1:8080 $SshUser@$ExternalIp"

    Write-Step "Deployment complete!"
    Write-Host "  Open the dashboard securely via SSH tunnel:" -ForegroundColor Green
    Write-Host "    $tunnelCmd"
    Write-Host "  Then visit: http://localhost:8080" -ForegroundColor Green
    Write-Host ""
    Write-Host "  Future updates (after pulling new code / bumping version):" -ForegroundColor DarkGray
    Write-Host "    .\scripts\deploy-gcp.ps1 -ProjectId $ProjectId -Zone $Zone -VmName $VmName -SshUser $SshUser -UpdateOnly"

    if ($OpenTunnel) {
        Write-Step "Opening SSH tunnel (Ctrl+C to close)"
        Write-Host "  Visit http://localhost:8080 in your browser."
        & ssh -i $SshKeyPath -L 8080:127.0.0.1:8080 "$SshUser@$ExternalIp"
    }
}
finally {
    Pop-Location
}

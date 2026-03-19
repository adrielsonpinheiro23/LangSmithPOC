# Push all tracked files to GitHub via Git Data API
# This bypasses credential manager issues entirely

param(
    [string]$Token = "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",
    [string]$Owner = "adrielsonpinheiro23",
    [string]$Repo = "LangSmithPOC",
    [string]$Branch = "main",
    [string]$CommitMessage = "feat: AI QA Evaluation POC - LangSmith + Playwright"
)

$headers = @{
    Authorization = "Bearer $Token"
    Accept = "application/vnd.github+json"
    "X-GitHub-Api-Version" = "2022-11-28"
}

$baseUrl = "https://api.github.com/repos/$Owner/$Repo"

function Invoke-GH {
    param([string]$Method, [string]$Url, $Body)
    $params = @{ Method = $Method; Uri = $Url; Headers = $headers; ContentType = "application/json" }
    if ($Body) { $params.Body = ($Body | ConvertTo-Json -Depth 10 -Compress) }
    Invoke-RestMethod @params
}

# Get list of tracked files from git
$files = git ls-tree -r HEAD --name-only
Write-Host "Found $($files.Count) files to push"

# Create blobs for each file
$treeEntries = @()
$count = 0
foreach ($file in $files) {
    $count++
    $filePath = Join-Path (Get-Location) $file
    
    # Skip .DS_Store
    if ($file -match '\.DS_Store') { continue }
    
    # Determine if binary
    $ext = [System.IO.Path]::GetExtension($file).ToLower()
    $isBinary = $ext -in @('.png', '.jpg', '.jpeg', '.gif', '.ico', '.whl', '.pyc')
    
    if ($isBinary) {
        $bytes = [System.IO.File]::ReadAllBytes($filePath)
        $b64 = [Convert]::ToBase64String($bytes)
        $body = @{ content = $b64; encoding = "base64" }
    } else {
        $content = [System.IO.File]::ReadAllText($filePath)
        $body = @{ content = $content; encoding = "utf-8" }
    }
    
    Write-Host "[$count/$($files.Count)] Creating blob: $file"
    $blob = Invoke-GH -Method POST -Url "$baseUrl/git/blobs" -Body $body
    
    # Determine file mode (executable scripts)
    $mode = "100644"
    if ($ext -eq '.sh') { $mode = "100755" }
    
    $treeEntries += @{
        path = $file.Replace('\', '/')
        mode = $mode
        type = "blob"
        sha  = $blob.sha
    }
}

Write-Host "`nCreating tree with $($treeEntries.Count) entries..."
$tree = Invoke-GH -Method POST -Url "$baseUrl/git/trees" -Body @{ tree = $treeEntries }
Write-Host "Tree SHA: $($tree.sha)"

# Create commit (no parent since repo is empty)
Write-Host "Creating commit..."
$commit = Invoke-GH -Method POST -Url "$baseUrl/git/commits" -Body @{
    message = $CommitMessage
    tree    = $tree.sha
}
Write-Host "Commit SHA: $($commit.sha)"

# Create/update the branch ref
Write-Host "Updating ref refs/heads/$Branch..."
try {
    # Try to create new ref (empty repo)
    Invoke-GH -Method POST -Url "$baseUrl/git/refs" -Body @{
        ref = "refs/heads/$Branch"
        sha = $commit.sha
    }
} catch {
    # If ref exists, update it
    Invoke-GH -Method PATCH -Url "$baseUrl/git/refs/heads/$Branch" -Body @{
        sha   = $commit.sha
        force = $true
    }
}

Write-Host "`nDone! Pushed to https://github.com/$Owner/$Repo"

# Build luoxueyinyue (music) spider jar — MusicCore 官方链路 + 洛雪聚合取流: javac (stub + android.jar) -> R8 obfuscate+dex -> zip (luoxueyinyue-spider.jar)
# Output: ..\..\guoju-api\果果音乐\lib\luoxueyinyue-spider.jar (classes.dex) + MD5 (for 果果音乐.json musics.jar)
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$srcDirs = @((Join-Path $root "src"), (Join-Path $root "stub"))
$outDir = Join-Path $root "build"

# 1. locate android.jar (highest API under platforms)
$androidJar = $null
$sdks = @()
if ($env:ANDROID_HOME -and (Test-Path $env:ANDROID_HOME)) { $sdks += $env:ANDROID_HOME }
if (Test-Path "D:\Tool\Android") { $sdks += "D:\Tool\Android" }
if (Test-Path "D:\Tool") { $sdks += "D:\Tool" }
foreach ($sdk in $sdks) {
    $platforms = Join-Path $sdk "platforms"
    if (-not (Test-Path $platforms)) { continue }
    $best = $null; $bestApi = -1
    Get-ChildItem -Path $platforms -Directory | ForEach-Object {
        $jar = Join-Path $_.FullName "android.jar"
        if (Test-Path $jar) {
            $api = 0
            if ($_.Name -match '(\d+)$') { $api = [int]$Matches[1] }
            if ($api -gt $bestApi) { $bestApi = $api; $best = $jar }
        }
    }
    if ($best) { $androidJar = $best; break }
}
if (-not $androidJar) { throw "android.jar not found (set ANDROID_HOME or check D:\Tool\platforms)" }
Write-Host "android.jar: $androidJar"

# 2. locate r8.jar (obfuscator + dexer)
$r8Candidates = @(
    "D:\Tool\Android\cmdline-tools\latest\lib\r8.jar",
    "D:\Tool\cmdline-tools\latest\lib\r8.jar"
)
$r8Jar = $r8Candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $r8Jar) { throw "r8.jar not found (check D:\Tool\Android\cmdline-tools)" }
Write-Host "r8.jar: $r8Jar"

# 3. clean + compile
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory -Path $outDir | Out-Null
$classes = Join-Path $outDir "classes"
New-Item -ItemType Directory -Path $classes | Out-Null

$sources = Get-ChildItem -Path $srcDirs -Recurse -Filter *.java | ForEach-Object { $_.FullName }
Write-Host "compiling $($sources.Count) source files"
$wrapperJar = Join-Path $root "libs\wrapper-java.jar"
$lambdaStubs = @("D:\Tool\Android\build-tools\35.0.0\core-lambda-stubs.jar",
    "D:\Tool\Android\build-tools\36.0.0\core-lambda-stubs.jar",
    "D:\Tool\build-tools\35.0.0\core-lambda-stubs.jar",
    "D:\Tool\build-tools\36.0.0\core-lambda-stubs.jar") | Where-Object { Test-Path $_ } | Select-Object -First 1
$cpArgs = @()
if (Test-Path $lambdaStubs) { $cpArgs += @("-bootclasspath", "$androidJar$([System.IO.Path]::PathSeparator)$lambdaStubs"); Write-Host "lambda stubs: $lambdaStubs" }
if (Test-Path $wrapperJar) { $cpArgs += @("-classpath", "$wrapperJar"); Write-Host "wrapper jar: $wrapperJar" }
& javac -encoding UTF-8 -source 8 -target 8 -nowarn -d "$classes" @cpArgs $sources
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

# 4. pack classes -> in.jar, then R8 rename-obfuscate + dex
Add-Type -AssemblyName System.IO.Compression
$inJar = Join-Path $outDir "in.jar"
$fsIn = [System.IO.File]::Create($inJar)
try {
    $zipIn = New-Object System.IO.Compression.ZipArchive($fsIn, [System.IO.Compression.ZipArchiveMode]::Create)
    Get-ChildItem -Path $classes -Recurse -Filter *.class | ForEach-Object {
        $rel = $_.FullName.Substring($classes.Length + 1).Replace("\", "/")
        $eIn = $zipIn.CreateEntry($rel)
        $esIn = $eIn.Open()
        $reader = [System.IO.File]::OpenRead($_.FullName)
        $reader.CopyTo($esIn)
        $reader.Dispose(); $esIn.Dispose()
    }
    $zipIn.Dispose()
} finally {
    $fsIn.Dispose()
}
$rules = Join-Path $root "proguard.rules"
if (-not (Test-Path $rules)) { throw "proguard.rules not found: $rules" }
$dexOutDir = Join-Path $outDir "dexout"
New-Item -ItemType Directory -Path $dexOutDir | Out-Null
$r8Args = @("--release", "--min-api", "21", "--lib", "$androidJar")
if (Test-Path $wrapperJar) { $r8Args += @("--lib", "$wrapperJar") }
$r8Args += @("--pg-conf", "$rules", "--pg-map-output", (Join-Path $outDir "mapping.txt"), "--output", "$dexOutDir", "$inJar")
& java -cp $r8Jar com.android.tools.r8.R8 @r8Args
if ($LASTEXITCODE -ne 0) { throw "R8 failed" }
$dexPath = Join-Path $dexOutDir "classes.dex"
if (-not (Test-Path $dexPath)) { throw "classes.dex not generated" }

# 5. zip (MANIFEST.MF + classes.dex, forward-slash entries)
Add-Type -AssemblyName System.IO.Compression
# guoju-api 已重构为 kele/src/guoju-api/{java,js} 双 flavor（2026-11-12），产物落 java flavor
$outRepoDir = Join-Path (Join-Path $root "..\..\..\guoju-api\java\果果音乐") "lib"
if (-not (Test-Path $outRepoDir)) { New-Item -ItemType Directory -Path $outRepoDir -Force | Out-Null }
$jarPath = Join-Path $outRepoDir "luoxueyinyue-spider.jar"
if (Test-Path $jarPath) { Remove-Item $jarPath -Force }
$fs = [System.IO.File]::Create($jarPath)
try {
    $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
    $e1 = $zip.CreateEntry("META-INF/MANIFEST.MF")
    $w = New-Object System.IO.StreamWriter($e1.Open())
    $w.Write("Manifest-Version: 1.0`r`n`r`n")
    $w.Dispose()
    $e2 = $zip.CreateEntry("classes.dex")
    $es = $e2.Open()
    $ds = [System.IO.File]::OpenRead($dexPath)
    $ds.CopyTo($es)
    $ds.Dispose(); $es.Dispose()
    $zip.Dispose()
} finally {
    $fs.Dispose()
}

# 6. md5
$md5 = (Get-FileHash $jarPath -Algorithm MD5).Hash.ToLower()
$size = (Get-Item $jarPath).Length
Write-Host ""
Write-Host "BUILD OK: $jarPath ($size bytes)"
Write-Host "MD5: $md5"

# 7. 自动同步 果果音乐.json 里全部 luoxueyinyue 源的 jar ref md5（原为手动更新，曾导致壳端 md5 校验不匹配回退旧 jar）
$jsonPath = Join-Path $root "..\..\..\guoju-api\java\果果音乐\果果音乐.json"
if (Test-Path $jsonPath) {
    $jsonRaw = [System.IO.File]::ReadAllText((Resolve-Path $jsonPath).ToString())
    $pattern = '(\./lib/luoxueyinyue-spider\.jar;md5;)[0-9a-f]{32}'
    $jsonNew = [regex]::Replace($jsonRaw, $pattern, ('${1}' + $md5))
    if ($jsonNew -ne $jsonRaw) {
        # 保持原文件 BOM/编码（UTF-8）
        [System.IO.File]::WriteAllText((Resolve-Path $jsonPath).ToString(), $jsonNew, (New-Object System.Text.UTF8Encoding($true)))
        Write-Host "果果音乐.json musics jar ref 已同步 -> $md5"
    } else {
        Write-Host "果果音乐.json musics jar ref 已是最新 ($md5)"
    }
} else {
    Write-Host "果果音乐.json 不存在，跳过 ref 同步: $jsonPath"
}

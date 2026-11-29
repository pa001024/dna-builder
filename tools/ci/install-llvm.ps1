# alpha / publish 工作流共用：镜像自带 LLVM 不满足 VS2026 MSVC STL 的 STL1000（需要 Clang >= 22），
# 已达标则跳过 choco 安装。入参来自工作流环境变量 LLVM_VERSION / LLVM_MIN_VERSION。
$clang = "C:\Program Files\LLVM\bin\clang.exe"
$min = [version]$env:LLVM_MIN_VERSION
function Get-ClangVersion {
    if (-not (Test-Path $clang)) { return [version]"0.0.0" }
    [version](((& $clang --version) | Select-Object -First 1) -replace '^.*?clang version (\d+\.\d+\.\d+).*$', '$1')
}
if ((Get-ClangVersion) -ge $min) {
    Write-Host "clang >= $min, skip install"
} else {
    choco install llvm -y --version=$env:LLVM_VERSION
    if ($LASTEXITCODE -ne 0) {
        choco uninstall llvm -y --ignore-uninstall-failure
        choco install llvm -y --version=$env:LLVM_VERSION
    }
    $current = Get-ClangVersion
    if ($current -lt $min) { throw "clang $current < required $min" }
    Write-Host "clang upgraded to $current"
}

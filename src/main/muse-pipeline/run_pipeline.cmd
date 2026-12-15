@echo off
rem 果果K歌精简曲库每日流水线（官方整库探针拉取 -> 转换 -> R2 发布）
rem 由计划任务 guoju-muse-pipeline 每日 03:30 触发；也可手动执行
cd /d E:/HelloWorld/project/guoju/third_party/interfaces/kele/src/main/muse-pipeline
echo ===== %date% %time% ===== >> pipeline.log
python build_muse_db.py --download --out work\gg_ktv.db --gzip --publish >> pipeline.log 2>&1
if errorlevel 1 (
  echo [FAIL] exit=%errorlevel% >> pipeline.log
  exit /b 1
)
echo [OK] >> pipeline.log

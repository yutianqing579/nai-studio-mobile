#!/usr/bin/env bash
# Downloads the tools build.sh needs into ./tools (no Android Studio or Gradle required).
set -euo pipefail
cd "$(dirname "$0")"
dl() { echo "→ $2"; curl -fsSL -o "$2" "$1"; }
dl https://github.com/iBotPeaches/Apktool/releases/download/v2.10.0/apktool_2.10.0.jar apktool.jar
dl https://github.com/patrickfav/uber-apk-signer/releases/download/v1.3.0/uber-apk-signer-1.3.0.jar uber-apk-signer.jar
dl https://github.com/pxb1988/dex2jar/releases/download/v2.1/dex2jar-2.1.zip dex2jar21.zip
dl https://raw.githubusercontent.com/Sable/android-platforms/master/android-30/android.jar android30.jar
mkdir -p bin d2j
unzip -o -q -j apktool.jar prebuilt/linux/aapt2_64 -d bin && chmod +x bin/aapt2_64
unzip -o -q dex2jar21.zip -d d2j
echo "完成。aapt2: $(bin/aapt2_64 version)"

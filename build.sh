#!/usr/bin/env bash
# Builds NAI 工作台 (Android) without Gradle: aapt2 + javac + dx + apksigner.
#   1. ./tools/fetch-tools.sh                 (once; needs JDK 11+, curl, unzip, zip)
#   2. KEYSTORE=... KS_ALIAS=... KS_PASS=... ./build.sh
# Without KEYSTORE the APK is signed with a throwaway debug key; it installs fine,
# but an update must be signed with the same key as the copy already on the phone.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
TOOLS="${TOOLS:-$ROOT/tools}"
OUT="$ROOT/build"
[ -x "$TOOLS/bin/aapt2_64" ] || { echo "缺少构建工具，请先运行 tools/fetch-tools.sh"; exit 1; }
rm -rf "$OUT"; mkdir -p "$OUT/assets" "$OUT/classes" "$OUT/gen"
cp -r "$ROOT/www" "$OUT/assets/www"
"$TOOLS/bin/aapt2_64" compile --dir "$ROOT/android/res" -o "$OUT/res.zip"
"$TOOLS/bin/aapt2_64" link -o "$OUT/base.apk" -I "$TOOLS/android30.jar" \
  --manifest "$ROOT/android/AndroidManifest.xml" -A "$OUT/assets" --java "$OUT/gen" \
  --min-sdk-version 24 --target-sdk-version 30 "$OUT/res.zip"
javac -nowarn -Xlint:-options -source 8 -target 8 -encoding UTF-8 -bootclasspath "$TOOLS/android30.jar" \
  -d "$OUT/classes" $(find "$ROOT/android/src" "$OUT/gen" -name '*.java')
java -cp "$TOOLS/d2j/dex-tools-2.1/lib/dx-27.0.3.jar" com.android.dx.command.Main --dex --min-sdk-version=24 \
  --output="$OUT/classes.dex" "$OUT/classes"
cp "$OUT/base.apk" "$OUT/unsigned.apk"
(cd "$OUT" && zip -q -j unsigned.apk classes.dex)
if [ -n "${KEYSTORE:-}" ]; then
  java -jar "$TOOLS/uber-apk-signer.jar" -a "$OUT/unsigned.apk" -o "$OUT/signed" \
    --ks "$KEYSTORE" --ksAlias "${KS_ALIAS:?}" --ksPass "${KS_PASS:?}" --ksKeyPass "${KS_KEY_PASS:-$KS_PASS}" --allowResign >/dev/null
else
  echo "未设置 KEYSTORE，使用调试密钥签名"
  java -jar "$TOOLS/uber-apk-signer.jar" -a "$OUT/unsigned.apk" -o "$OUT/signed" --allowResign >/dev/null
fi
mv "$OUT"/signed/*.apk "$OUT/NAI-Studio-Mobile.apk"
echo "$OUT/NAI-Studio-Mobile.apk"

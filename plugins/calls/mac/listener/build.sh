#!/bin/sh
# Builds Calls for Mac (Apple chips) on Linux and packs it into ../dist/Calls.zip, which the page Calls offers as a download.
# Signed for this build only (ad hoc). Needs go, curl, python3, and rcodesign (github.com/indygreg/apple-platform-rs) in PATH.
set -eu
export TZ=UTC
RUNTIME=1.32.0
RUNTIME_SHA256=8ddca23f532b9d4fbb279ba9b08dab6c0ac94fdc9aec2eb44a1db7049216c043
cd "$(dirname "$0")"
downloads=${XDG_CACHE_HOME:-$HOME/.cache}/calls-for-mac
name=onnxruntime-osx-arm64-$RUNTIME
mkdir -p "$downloads" ../dist
if [ ! -f "$downloads/$name.tgz" ]; then
	curl -fsSL -o "$downloads/$name.new" "https://github.com/microsoft/onnxruntime/releases/download/v$RUNTIME/$name.tgz"
	mv "$downloads/$name.new" "$downloads/$name.tgz"
fi
echo "$RUNTIME_SHA256  $downloads/$name.tgz" | sha256sum -c --quiet

work=$(mktemp -d)
app=$work/Calls.app/Contents
mkdir -p "$app/MacOS" "$app/Frameworks" "$app/Resources"
version=$(python3 -c 'import json; print(json.load(open("program.json"))["version"])')
sed "s/VERSION/$version/" bundle/Info.plist > "$app/Info.plist"
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$app/MacOS/calls" .
tar -xzf "$downloads/$name.tgz" -C "$work"
cp "$work/$name/lib/libonnxruntime.dylib" "$app/Frameworks/"
cp bundle/Calls.icns bundle/NOTICE.txt "$app/Resources/"
cp "$work/$name/LICENSE" "$app/Resources/onnxruntime-LICENSE.txt"
cp "$work/$name/ThirdPartyNotices.txt" "$app/Resources/onnxruntime-ThirdPartyNotices.txt"
cp "$(go list -m -f '{{.Dir}}' github.com/ebitengine/purego)/LICENSE" "$app/Resources/purego-LICENSE.txt"
cp "$(go env GOROOT)/LICENSE" "$app/Resources/go-LICENSE.txt"
rcodesign sign "$work/Calls.app" 2> "$work/sign.log" || { cat "$work/sign.log"; exit 1; }

python3 - "$work" ../dist/Calls.zip <<'PY'
import os, pathlib, sys, zipfile
work, target = pathlib.Path(sys.argv[1]), sys.argv[2]
with zipfile.ZipFile(target + ".new", "w", zipfile.ZIP_DEFLATED) as pack:
    for file in sorted((work / "Calls.app").rglob("*")):
        os.utime(file, (315619200, 315619200))  # 1980: the same source gives the same archive and hash
        pack.write(file, file.relative_to(work))  # keeps the right to run the program
os.replace(target + ".new", target)
PY
echo "Calls $version: $(du -h ../dist/Calls.zip | cut -f1)"

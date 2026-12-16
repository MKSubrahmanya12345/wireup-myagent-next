#!/usr/bin/env bash
# Fetch Termux's Android builds of proot (GPL-2.0) and libtalloc (LGPL-3.0)
# for one ABI and lay them out as jniLibs, so Android extracts them into the
# app's native-library folder where they may be executed:
#
#   <out>/<abi>/libproot.so          proot itself
#   <out>/<abi>/libproot-loader.so   proot's loader (PROOT_LOADER)
#   <out>/<abi>/libproot-loader32.so 32-bit loader, when the package has one
#   <out>/<abi>/libtalloc.so         proot's dependency (LGPL-3.0)
#   <out>/<abi>/libandroid-shmem.so  System V shared memory shim (BSD-3-Clause)
#
#   android/scripts/fetch-proot.sh <abi> <out-dir>     (abi: arm64-v8a | x86_64)
#
# Needs: curl, dpkg-deb, patchelf, readelf.
set -euo pipefail

ABI="${1:?abi}"
OUT="${2:?out dir}"
REPO="${TERMUX_REPO:-https://packages.termux.dev/apt/termux-main}"
case "$ABI" in
  arm64-v8a) TARCH=aarch64 ;;
  x86_64) TARCH=x86_64 ;;
  armeabi-v7a) TARCH=arm ;;
  *) echo "unsupported abi $ABI" >&2; exit 1 ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --retry 3 "$REPO/dists/stable/main/binary-$TARCH/Packages" -o "$WORK/Packages"

fetch() {
  local pkg="$1" file sha
  file="$(awk -v p="$pkg" '$1=="Package:"{cur=$2} cur==p && $1=="Filename:"{print $2; exit}' "$WORK/Packages")"
  sha="$(awk -v p="$pkg" '$1=="Package:"{cur=$2} cur==p && $1=="SHA256:"{print $2; exit}' "$WORK/Packages")"
  [[ -n "$file" ]] || { echo "package $pkg not found for $TARCH" >&2; exit 1; }
  echo "[proot] $pkg <- $file" >&2
  curl -fsSL --retry 3 "$REPO/$file" -o "$WORK/$pkg.deb"
  echo "$sha  $WORK/$pkg.deb" | sha256sum -c - >&2
  mkdir -p "$WORK/$pkg"
  dpkg-deb -x "$WORK/$pkg.deb" "$WORK/$pkg"
  awk -v p="$pkg" '$1=="Package:"{cur=$2} cur==p && $1=="Version:"{print $2; exit}' "$WORK/Packages" > "$WORK/$pkg.version"
}

fetch proot
fetch libtalloc
fetch libandroid-shmem

P="$WORK/proot/data/data/com.termux/files/usr"
T="$WORK/libtalloc/data/data/com.termux/files/usr"
S="$WORK/libandroid-shmem/data/data/com.termux/files/usr"
D="$OUT/$ABI"
mkdir -p "$D"
cp "$P/bin/proot" "$D/libproot.so"
cp "$P/libexec/proot/loader" "$D/libproot-loader.so"
[[ -f "$P/libexec/proot/loader32" ]] && cp "$P/libexec/proot/loader32" "$D/libproot-loader32.so"
TALLOC="$(find "$T/lib" -maxdepth 1 -type f -name 'libtalloc.so*' -print -quit)"
cp "$TALLOC" "$D/libtalloc.so"
SHMEM="$(find "$S/lib" -maxdepth 1 -type f -name 'libandroid-shmem.so*' -print -quit)"
cp "$SHMEM" "$D/libandroid-shmem.so"

# Termux binaries look for libtalloc.so.2 under the Termux prefix. Point them
# at the copy next to them instead.
patchelf --set-soname libtalloc.so "$D/libtalloc.so"
patchelf --replace-needed libtalloc.so.2 libtalloc.so "$D/libproot.so"
patchelf --set-soname libandroid-shmem.so "$D/libandroid-shmem.so"
for need in $(readelf -d "$D/libproot.so" | awk '/NEEDED/{gsub(/[\[\]]/,"",$5); print $5}'); do
  case "$need" in
    libandroid-shmem.so.*) patchelf --replace-needed "$need" libandroid-shmem.so "$D/libproot.so" ;;
  esac
done
for lib in "$D/libproot.so" "$D/libtalloc.so" "$D/libandroid-shmem.so"; do
  patchelf --remove-rpath "$lib" || true
done
chmod 0755 "$D"/*.so

# Fail loudly if proot gained a dependency that Android does not provide.
for lib in "$D/libproot.so" "$D/libtalloc.so" "$D/libandroid-shmem.so"; do
  readelf -d "$lib" | awk '/NEEDED/{gsub(/[\[\]]/,"",$5); print $5}' | while read -r need; do
    case "$need" in
      libc.so|libdl.so|libm.so|liblog.so|libtalloc.so|libandroid-shmem.so) ;;
      *) echo "unexpected dependency $need in $(basename "$lib")" >&2; exit 1 ;;
    esac
  done
done

{
  echo "proot $(cat "$WORK/proot.version") (GPL-2.0-or-later) from $REPO, source: https://github.com/termux/proot"
  echo "libtalloc $(cat "$WORK/libtalloc.version") (LGPL-3.0-or-later) from $REPO, source: https://talloc.samba.org/"
  echo "libandroid-shmem $(cat "$WORK/libandroid-shmem.version") (BSD-3-Clause) from $REPO, source: https://github.com/termux/libandroid-shmem"
} > "$OUT/$ABI.versions.txt"
cat "$OUT/$ABI.versions.txt"
ls -l "$D"

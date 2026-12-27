"""Build a self-contained Linux desktop ZIP from the shared desktop manifest."""

import argparse
import hashlib
import io
from pathlib import Path
import tarfile
import urllib.request
import zipfile
import tomllib


ROOT = Path(__file__).resolve().parents[1]
NODE = "v24.20.0"
# https://nodejs.org/dist/v24.20.0/SHASUMS256.txt
SHA256 = {
    "x64": "2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2",
    "arm64": "5f4ddab610c1ab2016b3c227cebdbf6d9495161487e4739c7b90090595f465f7",
}


def build(arch, output):
    manifest = (ROOT / "plugin.toml").read_text(encoding="utf-8")
    manifest = manifest.replace('entry = "runtime/node.exe"', 'entry = "runtime/node"')
    plugin = tomllib.loads(manifest)
    if plugin["runtime"]["entry"] != "runtime/node":
        raise ValueError("Unexpected desktop runtime entry")

    release = f"node-{NODE}-linux-{arch}"
    url = f"https://nodejs.org/dist/{NODE}/{release}.tar.xz"
    with urllib.request.urlopen(url, timeout=90) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != SHA256[arch]:
        raise ValueError(f"SHA-256 mismatch for {release}")

    output.mkdir(parents=True, exist_ok=True)
    archive = output / f"twitch-cleanfeed-streamnook-{plugin['version']}-linux-{arch}.zip"
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:xz") as dist, \
            zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as package:
        package.writestr("plugin.toml", manifest)
        # Local folder registration runs the entry directly. Set Unix mode even
        # when building on Windows so unzip restores the execute bits on Linux.
        entry = zipfile.ZipInfo("runtime/node")
        entry.create_system = 3
        entry.external_attr = 0o100755 << 16
        entry.compress_type = zipfile.ZIP_DEFLATED
        package.writestr(entry, dist.extractfile(f"{release}/bin/node").read())
        package.writestr("runtime/LICENSE", dist.extractfile(f"{release}/LICENSE").read())
        for folder in ("src", "test"):
            for path in sorted((ROOT / folder).glob("*.mjs")):
                package.write(path, path.relative_to(ROOT))
        for name in ("README.md", "LICENSE", "NOTICE", "TwitchAdBlock-MIT.txt",
                     "GiginoTV-Twitch-Adblock-MIT.txt"):
            package.write(ROOT / name, name)
    print(archive)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=SHA256, default="x64")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    build(args.arch, args.output)

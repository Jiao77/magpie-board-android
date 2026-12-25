#!/usr/bin/env python3
"""Build a local APK with Android SDK tools, without Gradle or project dependencies."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "app" / "src" / "main"
BUILD = ROOT / "app" / "build" / "standalone"
MANIFEST = SOURCE / "AndroidManifest.xml"
ANDROID = "{http://schemas.android.com/apk/res/android}"


def run(*command):
    subprocess.run([str(arg) for arg in command], check=True)


def tool(directory, name):
    options = (name + ".bat", name + ".exe", name) if os.name == "nt" else (name,)
    for option in options:
        path = directory / option
        if path.is_file():
            return path
    raise SystemExit(f"Missing Android SDK tool: {name} ({directory})")


def sdk_path():
    explicit = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    if explicit:
        return Path(explicit).expanduser()
    for candidate in (Path.home() / "Library/Android/sdk", Path.home() / "Android/Sdk",
                      Path("/opt/homebrew/share/android-commandlinetools")):
        if (candidate / "build-tools").is_dir():
            return candidate
    raise SystemExit("Set ANDROID_HOME to an Android SDK directory.")


def signing(mode):
    if mode == "release":
        path = os.environ.get("MAGPIE_SIGNING_KEYSTORE")
        alias = os.environ.get("MAGPIE_SIGNING_ALIAS")
        if not path or not Path(path).expanduser().is_file() or not alias or not os.environ.get("MAGPIE_SIGNING_STORE_PASS"):
            raise SystemExit("Release builds require an existing MAGPIE_SIGNING_KEYSTORE, MAGPIE_SIGNING_ALIAS, "
                             "and MAGPIE_SIGNING_STORE_PASS. Set MAGPIE_SIGNING_KEY_PASS if different.")
        key_pass = "MAGPIE_SIGNING_KEY_PASS" if os.environ.get("MAGPIE_SIGNING_KEY_PASS") else "MAGPIE_SIGNING_STORE_PASS"
        return ("--ks", Path(path).expanduser(), "--ks-key-alias", alias,
                "--ks-pass", "env:MAGPIE_SIGNING_STORE_PASS", "--key-pass", f"env:{key_pass}")

    # Standard Android debug credentials (not used for release signing).
    path = Path(os.environ.get("ANDROID_USER_HOME") or Path.home() / ".android") / "debug.keystore"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        run("keytool", "-genkeypair", "-keystore", path, "-alias", "androiddebugkey",
            "-storepass", "android", "-keypass", "android", "-keyalg", "RSA", "-keysize", 2048,
            "-validity", 10000, "-dname", "CN=Android Debug,O=Android,C=US")
    return ("--ks", path, "--ks-key-alias", "androiddebugkey", "--ks-pass", "pass:android", "--key-pass", "pass:android")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--release", dest="mode", action="store_const", const="release", help="sign with your existing release key")
    mode.add_argument("--unsigned", dest="mode", action="store_const", const="unsigned", help="only build and align")
    parser.set_defaults(mode="debug")
    args = parser.parse_args()

    manifest = ET.parse(MANIFEST).getroot()
    version = manifest.attrib[ANDROID + "versionName"]
    min_sdk = manifest.find("uses-sdk").attrib[ANDROID + "minSdkVersion"]
    sdk = sdk_path()
    build_tools = sdk / "build-tools"
    platforms = sdk / "platforms"
    versions = sorted((p for p in build_tools.glob("*") if re.fullmatch(r"\d+\.\d+\.\d+", p.name)),
                      key=lambda p: tuple(map(int, p.name.split("."))))
    installed = sorted((p for p in platforms.glob("android-*") if re.fullmatch(r"android-\d+", p.name)
                        and (p / "android.jar").is_file()), key=lambda p: int(p.name.split("-")[1]))
    if not versions or not installed:
        raise SystemExit(f"Install Android SDK build-tools and an API 35+ platform in {sdk}.")
    android_jar = installed[-1] / "android.jar"
    if int(installed[-1].name.split("-")[1]) < 35:
        raise SystemExit("Install an Android SDK API 35+ platform.")
    aapt2, d8, zipalign, apksigner = (tool(versions[-1], name) for name in ("aapt2", "d8", "zipalign", "apksigner"))
    sign_args = None if args.mode == "unsigned" else signing(args.mode)

    BUILD.mkdir(parents=True, exist_ok=True)
    suffix = "" if args.mode == "release" else "-" + args.mode
    output = BUILD / f"MagpieBoard-v{version}{suffix}.apk"
    with tempfile.TemporaryDirectory(dir=BUILD) as temp_dir:
        temp = Path(temp_dir)
        gen, classes, dex = (temp / name for name in ("gen", "classes", "dex"))
        for directory in (gen, classes, dex):
            directory.mkdir()
        resources = temp / "resources.zip"
        raw_apk, aligned, signed = (temp / name for name in ("raw.apk", "aligned.apk", "signed.apk"))
        run(aapt2, "compile", "--dir", SOURCE / "res", "-o", resources)
        debug_flags = ["--debug-mode", "--rename-manifest-package", manifest.attrib["package"] + ".debug"] if args.mode == "debug" else []
        run(aapt2, "link", "-I", android_jar, "--manifest", MANIFEST, "-A", SOURCE / "assets", "--java", gen,
            "-o", raw_apk, *debug_flags, resources)
        java = sorted((SOURCE / "java").rglob("*.java")) + sorted(gen.rglob("*.java"))
        stubs = versions[-1] / "core-lambda-stubs.jar"
        bootclasspath = os.pathsep.join(map(str, (android_jar, stubs)))
        run("javac", "-encoding", "UTF-8", "-source", 8, "-target", 8, "-bootclasspath", bootclasspath, "-d", classes, *java)
        run(d8, "--min-api", min_sdk, "--lib", android_jar, "--output", dex, *sorted(classes.rglob("*.class")))
        with zipfile.ZipFile(raw_apk, "a", compression=zipfile.ZIP_DEFLATED) as apk:
            for entry in sorted(dex.glob("classes*.dex")):
                apk.write(entry, entry.name)
        run(zipalign, "-f", 4, raw_apk, aligned)
        run(zipalign, "-c", 4, aligned)
        if sign_args:
            run(apksigner, "sign", *sign_args, "--v4-signing-enabled", "false", "--out", signed, aligned)
            run(apksigner, "verify", "-v", signed)
        shutil.move(signed if sign_args else aligned, output)
    print(f"{output.relative_to(ROOT)} ({output.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    main()

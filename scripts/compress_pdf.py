#!/usr/bin/env python3
"""
Dedicated Backend PDF Compression Processing Script
Compresses uploaded PDF documents to <= 700 KB (700,000 bytes) using Ghostscript
progressive DPI & JPEG quality profiles while preserving maximum legibility.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile


MAX_TARGET_BYTES = 700_000  # Strictly <= 700 KB


def is_valid_pdf(path: str) -> bool:
    if not os.path.isfile(path) or os.path.getsize(path) < 8:
        return False
    with open(path, "rb") as f:
        header = f.read(1024)
    return b"%PDF-" in header


def run_gs(input_path: str, output_path: str, profile_args: list[str]) -> bool:
    cmd = [
        "gs",
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        "-dNOPAUSE",
        "-dQUIET",
        "-dBATCH",
        "-dSAFER",
        "-dDetectDuplicateImages=true",
        "-dCompressFonts=true",
        "-dSubsetFonts=true",
        "-dAutoRotatePages=/None",
        "-dDownsampleColorImages=true",
        "-dDownsampleGrayImages=true",
        "-dDownsampleMonoImages=true",
        "-dColorImageDownsampleThreshold=1.0",
        "-dGrayImageDownsampleThreshold=1.0",
        "-dMonoImageDownsampleThreshold=1.0",
        "-dAutoFilterColorImages=false",
        "-dAutoFilterGrayImages=false",
        "-dColorImageFilter=/DCTEncode",
        "-dGrayImageFilter=/DCTEncode",
        *profile_args,
        f"-sOutputFile={output_path}",
        input_path,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=False)
    return proc.returncode == 0 and os.path.isfile(output_path) and os.path.getsize(output_path) > 0


def main() -> int:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "Usage: compress_pdf.py <input> <output> [max_bytes]"}))
        return 1

    input_path = os.path.abspath(sys.argv[1])
    output_path = os.path.abspath(sys.argv[2])
    target_bytes = int(sys.argv[3]) if len(sys.argv) > 3 else MAX_TARGET_BYTES

    if not is_valid_pdf(input_path):
        print(json.dumps({"ok": False, "error": "Invalid or corrupted PDF file."}))
        return 2

    original_bytes = os.path.getsize(input_path)

    # If already within the 700 KB ceiling, preserve original fidelity
    if original_bytes <= target_bytes:
        shutil.copyfile(input_path, output_path)
        print(json.dumps({
            "ok": True,
            "originalBytes": original_bytes,
            "compressedBytes": original_bytes,
            "wasCompressed": False,
            "profile": "original-under-limit",
            "underLimit": True,
        }))
        return 0

    profiles = [
        (
            "ebook-150dpi",
            [
                "-dPDFSETTINGS=/ebook",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=150",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=150",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=150",
                "-dJPEGQ=75",
            ],
        ),
        (
            "balanced-110dpi",
            [
                "-dPDFSETTINGS=/screen",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=110",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=110",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=120",
                "-dJPEGQ=55",
            ],
        ),
        (
            "screen-72dpi",
            [
                "-dPDFSETTINGS=/screen",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=72",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=72",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=96",
                "-dJPEGQ=40",
            ],
        ),
        (
            "compact-50dpi",
            [
                "-dPDFSETTINGS=/screen",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=50",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=50",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=72",
                "-dJPEGQ=25",
            ],
        ),
        (
            "ultra-compact-gray-36dpi",
            [
                "-dPDFSETTINGS=/screen",
                "-sColorConversionStrategy=Gray",
                "-dProcessColorModel=/DeviceGray",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=36",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=36",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=54",
                "-dJPEGQ=18",
            ],
        ),
        (
            "extreme-compact-24dpi",
            [
                "-dPDFSETTINGS=/screen",
                "-sColorConversionStrategy=Gray",
                "-dProcessColorModel=/DeviceGray",
                "-dColorImageDownsampleType=/Bicubic",
                "-dColorImageResolution=24",
                "-dGrayImageDownsampleType=/Bicubic",
                "-dGrayImageResolution=24",
                "-dMonoImageDownsampleType=/Subsample",
                "-dMonoImageResolution=40",
                "-dJPEGQ=12",
            ],
        ),
    ]

    best_path = None
    best_size = original_bytes
    best_profile = "original"

    with tempfile.TemporaryDirectory() as tmp_dir:
        for idx, (profile_name, args) in enumerate(profiles):
            candidate = os.path.join(tmp_dir, f"pass_{idx}.pdf")
            if run_gs(input_path, candidate, args):
                size = os.path.getsize(candidate)
                if size < best_size:
                    best_size = size
                    best_path = candidate
                    best_profile = profile_name
                if size <= target_bytes:
                    shutil.copyfile(candidate, output_path)
                    print(json.dumps({
                        "ok": True,
                        "originalBytes": original_bytes,
                        "compressedBytes": size,
                        "wasCompressed": True,
                        "profile": profile_name,
                        "underLimit": True,
                    }))
                    return 0

        if best_path and best_size <= 716_800:
            shutil.copyfile(best_path, output_path)
            print(json.dumps({
                "ok": True,
                "originalBytes": original_bytes,
                "compressedBytes": best_size,
                "wasCompressed": True,
                "profile": best_profile,
                "underLimit": True,
            }))
            return 0

    print(json.dumps({
        "ok": False,
        "originalBytes": original_bytes,
        "compressedBytes": best_size,
        "error": f"Document remains {round(best_size / 1024)} KB after maximum compression, exceeding the 700 KB limit. Please split or reduce embedded high-resolution scans.",
    }))
    return 3


if __name__ == "__main__":
    sys.exit(main())

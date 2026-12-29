#!/home/administrator/.local/share/uv/tools/pymobiledevice3/bin/python
"""
Record live iPad screen video over USB via a single persistent pymobiledevice3
DVT userspace tunnel + Screenshot instrument, then encode to H.264 MP4 with
exact per-frame wall-clock durations and extract 3 verification keyframes.

Usage:
  record-ipad-dvt-video.py --udid <UDID> --seconds 25 --out <path.mp4>
"""
import argparse
import asyncio
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from pymobiledevice3.remote import userspace_tunnel
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.screenshot import Screenshot


async def record(udid: str, seconds: float, out_path: Path, scale: str) -> None:
    tmp_dir = Path(tempfile.mkdtemp(prefix="ipad-dvt-rec-"))
    try:
        rsd = await userspace_tunnel.establish_userspace_rsd(serial=udid)
        frames: list[tuple[Path, float]] = []
        t0 = time.monotonic()
        print(f"[ipad-rec] Connected to {udid}; capturing for {seconds:.1f}s...", flush=True)
        async with DvtProvider(rsd) as dvt, Screenshot(dvt) as screenshot:
            idx = 0
            while True:
                now = time.monotonic()
                elapsed = now - t0
                if elapsed >= seconds and idx >= 2:
                    break
                data = await screenshot.get_screenshot()
                ts = time.monotonic() - t0
                frame_path = tmp_dir / f"f{idx:05d}.png"
                frame_path.write_bytes(data)
                frames.append((frame_path, ts))
                idx += 1
                if idx % 10 == 0:
                    print(f"[ipad-rec] {idx} frames ({ts:.1f}s, {idx / max(ts, 0.01):.1f} cap-fps)", flush=True)
        await rsd.close()

        total_dur = frames[-1][1] - frames[0][1] if len(frames) > 1 else seconds
        print(f"[ipad-rec] Captured {len(frames)} frames in {total_dur:.2f}s ({len(frames)/max(total_dur,0.01):.1f} fps)", flush=True)

        concat_file = tmp_dir / "frames.txt"
        lines = []
        for i, (fp, ts) in enumerate(frames):
            dur = (frames[i + 1][1] - ts) if i + 1 < len(frames) else 0.1
            dur = max(0.02, min(dur, 1.0))
            lines.append(f"file '{fp}'\nduration {dur:.4f}\n")
        lines.append(f"file '{frames[-1][0]}'\n")
        concat_file.write_text("".join(lines), encoding="utf-8")

        out_path.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat_file),
            "-vf", f"scale={scale}:flags=lanczos",
            "-c:v", "libx264", "-preset", "medium", "-crf", "22",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            "-r", "30",
            str(out_path),
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        kf_dir = out_path.parent / "keyframes"
        kf_dir.mkdir(parents=True, exist_ok=True)
        for k, frac in enumerate([0.1, 0.5, 0.9], start=1):
            src = frames[min(len(frames) - 1, int(len(frames) * frac))][0]
            shutil.copyfile(src, kf_dir / f"{out_path.stem}-k{k}.png")
        size_mb = out_path.stat().st_size / (1024 * 1024)
        print(f"[ipad-rec] Encoded {out_path} ({size_mb:.2f} MB, {total_dur:.1f}s)", flush=True)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--udid", required=True)
    p.add_argument("--seconds", type=float, default=25.0)
    p.add_argument("--out", required=True)
    p.add_argument("--scale", default="1280:-2")
    args = p.parse_args()
    asyncio.run(record(args.udid, args.seconds, Path(args.out), args.scale))


if __name__ == "__main__":
    main()

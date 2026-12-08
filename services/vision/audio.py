from __future__ import annotations

import math
import shutil
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Any

import numpy as np


@dataclass
class ClapConfig:
    sample_rate: int = 16000
    chunk_samples: int = 320  # 20 ms at 16 kHz
    min_rms: float = 0.020
    peak_to_floor_ratio: float = 3.2
    attack_ratio: float = 1.5
    min_gap_sec: float = 0.14
    max_gap_sec: float = 1.05
    required_claps: int = 3
    cooldown_sec: float = 3.5
    inference_window_sec: float = 5.0


class ThreeClapDetector:
    """Adaptive noise-floor transient detector supporting configurable clap counts & window."""

    def __init__(self, config: ClapConfig | None = None):
        self.cfg = config or ClapConfig()
        self._valid_counts: list[int] = [self.cfg.required_claps]
        self._burst_settle_sec: float = 0.55
        self._noise_floor: float = 0.008
        self._prev_rms: float = 0.008
        self._clap_times: deque[float] = deque(maxlen=8)
        self._last_clap_ts: float = -999.0
        self._last_trigger_ts: float = -999.0
        self._active_until_ts: float = 0.0
        self._active_clap_count: int | None = None
        self._latest_rms_db: float = -90.0
        self._trigger_count: int = 0

    def configure(self, valid_counts: list[int], listen_window_sec: float) -> None:
        cleaned = sorted({max(2, min(5, int(c))) for c in valid_counts})
        self._valid_counts = cleaned or [3]
        self.cfg.required_claps = self._valid_counts[0]
        self.cfg.inference_window_sec = max(2.0, min(15.0, float(listen_window_sec)))

    def _fire_trigger(self, count: int, now_sec: float) -> bool:
        if (now_sec - self._last_trigger_ts) < self.cfg.cooldown_sec:
            self._clap_times.clear()
            return False
        self._last_trigger_ts = now_sec
        self._active_until_ts = now_sec + self.cfg.inference_window_sec
        self._active_clap_count = count
        self._trigger_count += 1
        self._clap_times.clear()
        return True

    def _check_settled_burst(self, now_sec: float) -> bool:
        if not self._clap_times:
            return False
        elapsed = now_sec - self._clap_times[-1]
        count = len(self._clap_times)
        if elapsed >= self._burst_settle_sec and count in self._valid_counts:
            return self._fire_trigger(count, now_sec)
        if elapsed > self.cfg.max_gap_sec:
            self._clap_times.clear()
        return False

    def process_pcm(self, pcm_float: np.ndarray, now_sec: float) -> bool:
        """Process one mono float32 chunk in [-1, 1]. Returns True when a clap sequence fires."""
        if pcm_float.size == 0:
            return False

        rms = float(np.sqrt(np.mean(pcm_float * pcm_float)))
        self._latest_rms_db = round(20.0 * math.log10(max(rms, 1e-6)), 1)

        threshold = max(self.cfg.min_rms, self._noise_floor * self.cfg.peak_to_floor_ratio)
        baseline = min(self._prev_rms, self._noise_floor * 1.5)
        is_sharp_attack = rms > baseline * self.cfg.attack_ratio

        triggered = False
        max_target = max(self._valid_counts)

        if (
            rms >= threshold
            and is_sharp_attack
            and (now_sec - self._last_clap_ts) >= self.cfg.min_gap_sec
        ):
            self._last_clap_ts = now_sec
            if self._clap_times and (now_sec - self._clap_times[-1]) > self.cfg.max_gap_sec:
                self._clap_times.clear()
            self._clap_times.append(now_sec)

            if len(self._clap_times) >= max_target:
                recent = list(self._clap_times)[-max_target:]
                max_total_span = self.cfg.max_gap_sec * (max_target - 1)
                if (recent[-1] - recent[0]) <= max_total_span:
                    triggered = self._fire_trigger(max_target, now_sec)
        else:
            triggered = self._check_settled_burst(now_sec)
            alpha = 0.04 if rms > self._noise_floor else 0.08
            self._noise_floor = (1.0 - alpha) * self._noise_floor + alpha * rms

        self._prev_rms = rms
        return triggered

    def trigger_manual_test(self, now_sec: float, clap_count: int | None = None) -> None:
        self._last_trigger_ts = now_sec
        self._active_until_ts = now_sec + self.cfg.inference_window_sec
        self._active_clap_count = clap_count if clap_count is not None else self._valid_counts[0]
        self._trigger_count += 1
        self._clap_times.clear()

    def is_inference_active(self, now_sec: float) -> bool:
        self._check_settled_burst(now_sec)
        if now_sec <= self._active_until_ts:
            return True
        self._active_clap_count = None
        return False

    def active_clap_count(self, now_sec: float) -> int | None:
        return self._active_clap_count if self.is_inference_active(now_sec) else None

    def consume_window(self) -> None:
        self._active_until_ts = 0.0
        self._active_clap_count = None
        self._clap_times.clear()

    def status(self, now_sec: float) -> dict[str, Any]:
        active = self.is_inference_active(now_sec)
        pending = (
            len(self._clap_times)
            if self._clap_times and (now_sec - self._clap_times[-1]) <= self.cfg.max_gap_sec
            else 0
        )
        return {
            "rmsDb": self._latest_rms_db,
            "noiseFloorDb": round(20.0 * math.log10(max(self._noise_floor, 1e-6)), 1),
            "pendingClaps": pending,
            "requiredClaps": self._valid_counts[0],
            "validClapCounts": list(self._valid_counts),
            "listenWindowSec": self.cfg.inference_window_sec,
            "activeClapCount": self._active_clap_count if active else None,
            "triggerCount": self._trigger_count,
            "inferenceActive": active,
            "activeRemainingSec": round(max(0.0, self._active_until_ts - now_sec), 2),
        }


class AudioMonitorThread:
    """Continuously decodes a camera's RTSP audio track via FFmpeg and runs ThreeClapDetector."""

    def __init__(self, camera_id: str, stream_url: str | None, enabled: bool = True):
        self.camera_id = camera_id
        self.stream_url = stream_url
        self.enabled = enabled
        self.detector = ThreeClapDetector()
        self._lock = threading.Lock()
        self._running = False
        self._connected = False
        self._last_error: str | None = None
        self._stop_event = threading.Event()
        self._proc: subprocess.Popen[bytes] | None = None
        self._thread: threading.Thread | None = None

        if enabled and stream_url:
            self._thread = threading.Thread(target=self._loop, daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        proc = self._proc
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.5)

    def _loop(self) -> None:
        ffmpeg_bin = shutil.which("ffmpeg")
        if not ffmpeg_bin:
            self._last_error = "ffmpeg not found in PATH"
            return

        self._running = True
        chunk_bytes = self.detector.cfg.chunk_samples * 2  # 16-bit mono PCM

        while not self._stop_event.is_set():
            cmd = [
                ffmpeg_bin,
                "-loglevel",
                "error",
                "-rtsp_transport",
                "tcp",
                "-allowed_media_types",
                "audio",
                "-fflags",
                "nobuffer",
                "-flags",
                "low_delay",
                "-i",
                self.stream_url or "",
                "-vn",
                "-ac",
                "1",
                "-ar",
                str(self.detector.cfg.sample_rate),
                "-f",
                "s16le",
                "-",
            ]
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                self._proc = proc
                self._connected = True
                self._last_error = None

                while not self._stop_event.is_set():
                    if proc.stdout is None:
                        break
                    raw = proc.stdout.read(chunk_bytes)
                    if not raw or len(raw) < chunk_bytes:
                        self._connected = False
                        self._last_error = "RTSP audio stream ended; reconnecting"
                        break
                    pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                    with self._lock:
                        self.detector.process_pcm(pcm, time.monotonic())
            except Exception as exc:
                self._connected = False
                self._last_error = str(exc)
            finally:
                if self._proc and self._proc.poll() is None:
                    try:
                        self._proc.terminate()
                    except Exception:
                        pass
                self._proc = None

            if not self._stop_event.is_set():
                time.sleep(2.0)

        self._running = False

    def configure(self, valid_counts: list[int], listen_window_sec: float) -> dict[str, Any]:
        with self._lock:
            self.detector.configure(valid_counts, listen_window_sec)
        return self.status()

    def trigger_test(self, clap_count: int | None = None) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            self.detector.trigger_manual_test(now, clap_count=clap_count)
        return self.status()

    def is_inference_active(self) -> bool:
        with self._lock:
            return self.detector.is_inference_active(time.monotonic())

    def active_clap_count(self) -> int | None:
        with self._lock:
            return self.detector.active_clap_count(time.monotonic())

    def consume_window(self) -> dict[str, Any]:
        with self._lock:
            self.detector.consume_window()
        return self.status()

    def status(self) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            det_status = self.detector.status(now)
        return {
            "cameraId": self.camera_id,
            "enabled": self.enabled,
            "running": self._running,
            "connected": self._connected,
            "lastError": self._last_error,
            **det_status,
        }

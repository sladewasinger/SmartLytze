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
    trigger_mode: str = "snaps_and_claps"
    sensitivity: float = 0.65


class ThreeClapDetector:
    """Adaptive noise-floor clap & high-frequency finger-snap detector with rolling burst support."""

    def __init__(self, config: ClapConfig | None = None):
        self.cfg = config or ClapConfig()
        self._valid_counts: list[int] = [self.cfg.required_claps]
        self._burst_settle_sec: float = 0.55
        self._trigger_mode: str = (
            self.cfg.trigger_mode if self.cfg.trigger_mode in ("snaps_and_claps", "claps") else "snaps_and_claps"
        )
        self._sensitivity: float = max(0.1, min(1.0, float(self.cfg.sensitivity)))
        self._noise_floor: float = 0.008
        self._prev_rms: float = 0.008
        self._hf_noise_floor: float = 0.005
        self._hf_env: float = 0.005
        self._muted_until_ts: float = 0.0
        self._clap_times: deque[float] = deque(maxlen=8)
        self._clap_snrs: deque[float] = deque(maxlen=8)
        self._last_clap_ts: float = -999.0
        self._last_trigger_ts: float = -999.0
        self._last_trigger_snr: float = 0.0
        self._last_trigger_wall_ts: float = 0.0
        self._active_until_ts: float = 0.0
        self._active_clap_count: int | None = None
        self._latest_rms_db: float = -90.0
        self._trigger_count: int = 0

    def configure(
        self,
        valid_counts: list[int],
        listen_window_sec: float,
        trigger_mode: str | None = None,
        sensitivity: float | None = None,
    ) -> None:
        cleaned = sorted({max(2, min(5, int(c))) for c in valid_counts})
        self._valid_counts = cleaned or [3]
        self.cfg.required_claps = self._valid_counts[0]
        self.cfg.inference_window_sec = max(2.0, min(15.0, float(listen_window_sec)))
        if trigger_mode is not None and trigger_mode in ("snaps_and_claps", "claps"):
            self._trigger_mode = trigger_mode
        if sensitivity is not None:
            self._sensitivity = max(0.1, min(1.0, float(sensitivity)))

    def mute_for(self, duration_sec: float, now_sec: float) -> None:
        """Temporarily suppress detection & noise-floor updates (e.g. while camera speaker chimes)."""
        self._muted_until_ts = max(self._muted_until_ts, now_sec + max(0.0, float(duration_sec)))
        self._clap_times.clear()
        self._clap_snrs.clear()

    def _fire_trigger(self, count: int, now_sec: float, snr_samples: list[float] | None = None) -> bool:
        if (now_sec - self._last_trigger_ts) < self.cfg.cooldown_sec:
            self._clap_times.clear()
            self._clap_snrs.clear()
            return False
        self._last_trigger_ts = now_sec
        self._active_until_ts = now_sec + self.cfg.inference_window_sec
        self._active_clap_count = count
        snrs = snr_samples if snr_samples is not None else list(self._clap_snrs)
        self._last_trigger_snr = round(float(max(snrs)) if snrs else 1.0, 3)
        self._last_trigger_wall_ts = time.time()
        self._trigger_count += 1
        self._clap_times.clear()
        self._clap_snrs.clear()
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
            self._clap_snrs.clear()
        return False

    def process_pcm(self, pcm_float: np.ndarray, now_sec: float) -> bool:
        """Process one mono float32 chunk in [-1, 1]. Returns True when a snap/clap sequence fires."""
        if pcm_float.size == 0:
            return False

        rms = float(np.sqrt(np.mean(pcm_float * pcm_float)))
        self._latest_rms_db = round(20.0 * math.log10(max(rms, 1e-6)), 1)

        if now_sec < self._muted_until_ts:
            self._prev_rms = rms
            return False

        scale = 1.0 + (0.65 - self._sensitivity) * 0.9
        threshold = max(
            self.cfg.min_rms * scale,
            self._noise_floor * self.cfg.peak_to_floor_ratio * scale,
        )
        # Compare against actual previous RMS (and noise floor) so steady loud sounds never look like sharp attacks
        baseline = max(self._prev_rms, self._noise_floor)
        is_clap = (rms >= threshold) and (rms > baseline * self.cfg.attack_ratio)

        # High-frequency sub-frame snap detector (isolates 2-7 kHz short finger-snap transients)
        hf_chunk_rms = 0.0
        hf_sub_rms = 0.0
        hf_thresh = 1.0
        is_snap = False
        if self._trigger_mode == "snaps_and_claps" and pcm_float.size >= 8:
            hp = pcm_float[1:] - 0.85 * pcm_float[:-1]
            hf_chunk_rms = float(np.sqrt(np.mean(hp * hp)))
            sub_len = max(2, hp.size // 4)
            hf_sub_rms = max(
                float(np.sqrt(np.mean(hp[k * sub_len : (k + 1) * sub_len] ** 2)))
                for k in range(4)
                if k * sub_len < hp.size
            )
            hf_peak = float(np.max(np.abs(hp)))
            crest = hf_peak / max(rms, 1e-5)

            t_sens = (self._sensitivity - 0.1) / 0.9
            hf_min_rms = 0.028 - t_sens * 0.020
            hf_ratio = 4.2 - t_sens * 1.8
            hf_thresh = max(hf_min_rms, self._hf_noise_floor * hf_ratio)
            hf_baseline = max(self._hf_env, self._hf_noise_floor)
            is_snap = (
                hf_sub_rms >= hf_thresh
                and hf_sub_rms > hf_baseline * 1.65
                and crest >= 2.2
            )

        triggered = False
        max_target = max(self._valid_counts)
        in_refractory = (now_sec - self._last_clap_ts) < self.cfg.min_gap_sec

        if (is_clap or is_snap) and not in_refractory:
            self._last_clap_ts = now_sec
            if self._clap_times and (now_sec - self._clap_times[-1]) > self.cfg.max_gap_sec:
                self._clap_times.clear()
                self._clap_snrs.clear()
            self._clap_times.append(now_sec)
            clap_snr = rms / max(self._noise_floor, 1e-4)
            snap_snr = hf_sub_rms / max(self._hf_noise_floor, 1e-4)
            self._clap_snrs.append(max(clap_snr, snap_snr))

            if len(self._clap_times) >= max_target:
                recent = list(self._clap_times)[-max_target:]
                recent_snrs = list(self._clap_snrs)[-max_target:]
                max_total_span = self.cfg.max_gap_sec * (max_target - 1)
                if (recent[-1] - recent[0]) <= max_total_span:
                    triggered = self._fire_trigger(max_target, now_sec, recent_snrs)
        else:
            if len(self._valid_counts) > 1:
                triggered = self._check_settled_burst(now_sec)
            elif self._clap_times and (now_sec - self._clap_times[-1]) > self.cfg.max_gap_sec:
                self._clap_times.clear()
                self._clap_snrs.clear()

            # Freeze noise-floor adaptation during echo tails or above-threshold spikes
            if not in_refractory and rms < threshold:
                alpha = 0.04 if rms > self._noise_floor else 0.08
                self._noise_floor = (1.0 - alpha) * self._noise_floor + alpha * rms
            if (
                self._trigger_mode == "snaps_and_claps"
                and not in_refractory
                and hf_sub_rms < hf_thresh
            ):
                hf_alpha = 0.04 if hf_sub_rms > self._hf_noise_floor else 0.08
                self._hf_noise_floor = (1.0 - hf_alpha) * self._hf_noise_floor + hf_alpha * hf_sub_rms

        self._prev_rms = rms
        if self._trigger_mode == "snaps_and_claps":
            self._hf_env = max(hf_chunk_rms, self._hf_env * 0.88)
        return triggered

    def trigger_manual_test(self, now_sec: float, clap_count: int | None = None, snr: float = 10.0) -> None:
        self._last_trigger_ts = now_sec
        self._last_trigger_snr = float(snr)
        self._last_trigger_wall_ts = time.time()
        self._active_until_ts = now_sec + self.cfg.inference_window_sec
        self._active_clap_count = clap_count if clap_count is not None else self._valid_counts[0]
        self._trigger_count += 1
        self._clap_times.clear()
        self._clap_snrs.clear()

    def extend_window(self, extra_sec: float, now_sec: float) -> bool:
        if now_sec <= self._active_until_ts:
            clamped = max(1.0, min(15.0, float(extra_sec)))
            self._active_until_ts = max(self._active_until_ts, now_sec + clamped)
            return True
        return False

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
        self._clap_snrs.clear()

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
            "lastTriggerSnr": self._last_trigger_snr,
            "lastTriggerWallTs": self._last_trigger_wall_ts,
            "inferenceActive": active,
            "activeRemainingSec": round(max(0.0, self._active_until_ts - now_sec), 2),
            "triggerMode": self._trigger_mode,
            "sensitivity": round(self._sensitivity, 2),
            "muted": now_sec < self._muted_until_ts,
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

    def _reap_proc(self, proc: subprocess.Popen[bytes] | None) -> None:
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=1.0)
                    except subprocess.TimeoutExpired:
                        pass
            else:
                try:
                    proc.wait(timeout=0.5)
                except Exception:
                    pass
        except Exception:
            pass
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except Exception:
                pass

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            proc = self._proc
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.5)
        with self._lock:
            proc = self._proc
            self._proc = None
        self._reap_proc(proc)

    def _loop(self) -> None:
        ffmpeg_bin = shutil.which("ffmpeg")
        if not ffmpeg_bin:
            with self._lock:
                self._last_error = "ffmpeg not found in PATH"
            return

        with self._lock:
            self._running = True
        chunk_bytes = self.detector.cfg.chunk_samples * 2  # 16-bit mono PCM

        while not self._stop_event.is_set():
            cmd = [
                ffmpeg_bin,
                "-loglevel",
                "error",
                "-rtsp_transport",
                "tcp",
                "-timeout",
                "5000000",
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
            proc: subprocess.Popen[bytes] | None = None
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                )
                with self._lock:
                    self._proc = proc
                    self._last_error = None

                while not self._stop_event.is_set():
                    if proc.stdout is None:
                        break
                    raw = proc.stdout.read(chunk_bytes)
                    if not raw or len(raw) < chunk_bytes:
                        with self._lock:
                            self._connected = False
                            self._last_error = "RTSP audio stream ended; reconnecting"
                        break
                    pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                    with self._lock:
                        self._connected = True
                        self._last_error = None
                        self.detector.process_pcm(pcm, time.monotonic())
            except Exception as exc:
                with self._lock:
                    self._connected = False
                    self._last_error = str(exc)
            finally:
                with self._lock:
                    if self._proc is proc:
                        self._proc = None
                self._reap_proc(proc)

            if not self._stop_event.is_set():
                self._stop_event.wait(2.0)

        with self._lock:
            self._running = False
            self._connected = False

    def configure(
        self,
        valid_counts: list[int],
        listen_window_sec: float,
        trigger_mode: str | None = None,
        sensitivity: float | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            self.detector.configure(
                valid_counts,
                listen_window_sec,
                trigger_mode=trigger_mode,
                sensitivity=sensitivity,
            )
        return self.status()

    def mute_for(self, duration_sec: float = 0.75) -> None:
        now = time.monotonic()
        with self._lock:
            self.detector.mute_for(duration_sec, now)

    def trigger_test(self, clap_count: int | None = None, snr: float = 10.0) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            self.detector.trigger_manual_test(now, clap_count=clap_count, snr=snr)
        return self.status()

    def extend_window(self, extra_sec: float = 3.5) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            self.detector.extend_window(extra_sec, now)
        return self.status()

    def inference_state(self) -> tuple[bool, int | None]:
        now = time.monotonic()
        with self._lock:
            active = self.detector.is_inference_active(now)
            count = self.detector.active_clap_count(now) if active else None
            return active, count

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
            running = self._running
            connected = self._connected
            last_error = self._last_error
        return {
            "cameraId": self.camera_id,
            "enabled": self.enabled,
            "running": running,
            "connected": connected,
            "lastError": last_error,
            **det_status,
        }

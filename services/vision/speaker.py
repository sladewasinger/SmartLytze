from __future__ import annotations

import base64
import hashlib
import logging
import math
import random
import re
import socket
import struct
import threading
import time
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

import numpy as np

from capture import redact_stream_credentials, validate_stream_url

logger = logging.getLogger("smartlytze.vision.speaker")

VALID_BEEP_PRESETS: tuple[str, ...] = (
    "classic",
    "soft_bell",
    "retro_arcade",
    "sci_fi",
    "marimba",
    "short_click",
    "silent",
)

CHIME_SPECS: dict[str, list[tuple[float, float]]] = {
    # (freq_hz, duration_sec) — freq_hz == 0.0 produces silence
    "wake": [(660.0, 0.075), (0.0, 0.015), (880.0, 0.085)],
    "confirm": [(880.0, 0.055), (0.0, 0.015), (1175.0, 0.065)],
    "timeout": [(330.0, 0.070), (0.0, 0.015), (260.0, 0.080)],
}

_PRESET_NOTE_SPECS: dict[str, dict[str, list[tuple[float, float, float]]]] = {
    # preset -> cue -> list of (freq_start_hz, freq_end_hz, duration_sec); 0.0 == silence
    "classic": {
        cue: [(f, f, d) for f, d in segs] for cue, segs in CHIME_SPECS.items()
    },
    "soft_bell": {
        "wake": [(523.25, 523.25, 0.11), (0.0, 0.0, 0.015), (659.25, 659.25, 0.14)],
        "confirm": [(659.25, 659.25, 0.085), (0.0, 0.0, 0.012), (783.99, 783.99, 0.12)],
        "timeout": [(440.0, 440.0, 0.10), (0.0, 0.0, 0.015), (349.23, 349.23, 0.13)],
    },
    "retro_arcade": {
        "wake": [(523.25, 523.25, 0.048), (659.25, 659.25, 0.048), (783.99, 783.99, 0.072)],
        "confirm": [(783.99, 783.99, 0.045), (0.0, 0.0, 0.010), (1046.5, 1046.5, 0.075)],
        "timeout": [(440.0, 440.0, 0.052), (349.23, 349.23, 0.052), (293.66, 293.66, 0.085)],
    },
    "sci_fi": {
        "wake": [(700.0, 1450.0, 0.095), (0.0, 0.0, 0.012), (1450.0, 1450.0, 0.055)],
        "confirm": [(900.0, 1600.0, 0.065), (0.0, 0.0, 0.012), (1200.0, 1900.0, 0.070)],
        "timeout": [(850.0, 360.0, 0.140)],
    },
    "marimba": {
        "wake": [(587.33, 587.33, 0.068), (0.0, 0.0, 0.012), (880.0, 880.0, 0.085)],
        "confirm": [(783.99, 783.99, 0.050), (1046.5, 1046.5, 0.050), (1318.5, 1318.5, 0.075)],
        "timeout": [(392.0, 392.0, 0.065), (0.0, 0.0, 0.012), (293.66, 293.66, 0.085)],
    },
    "short_click": {
        "wake": [(1100.0, 1100.0, 0.028)],
        "confirm": [(1450.0, 1450.0, 0.024), (0.0, 0.0, 0.018), (1800.0, 1800.0, 0.024)],
        "timeout": [(500.0, 500.0, 0.035)],
    },
}


def _apply_edge_fades(wave: np.ndarray, fade_samples: int) -> np.ndarray:
    f = min(fade_samples, len(wave) // 2)
    if f > 0:
        win = 0.5 * (1.0 - np.cos(np.pi * np.arange(f, dtype=np.float32) / float(f)))
        wave[:f] *= win
        wave[-f:] *= win[::-1]
    return wave


def _render_tone_segment(
    f_start: float,
    f_end: float,
    dur_sec: float,
    sample_rate: int,
    amplitude: float,
    preset: str,
) -> np.ndarray:
    n = max(1, int(round(sample_rate * dur_sec)))
    if f_start <= 0.0 and f_end <= 0.0:
        return np.zeros(n, dtype=np.float32)

    t = np.arange(n, dtype=np.float32) / float(sample_rate)
    if abs(f_end - f_start) < 1e-3:
        phase = 2.0 * math.pi * f_start * t
    else:
        freqs = np.linspace(f_start, f_end, n, dtype=np.float32)
        phase = 2.0 * math.pi * np.cumsum(freqs) / float(sample_rate)

    if preset == "soft_bell":
        wave = (np.sin(phase) + 0.22 * np.sin(2.0 * phase)) * np.exp(-4.5 * t) * float(amplitude)
    elif preset == "retro_arcade":
        wave = (np.tanh(2.4 * np.sin(phase)) / 2.4) * float(amplitude) * 1.15
    elif preset == "marimba":
        wave = (np.sin(phase) + 0.12 * np.sin(4.0 * phase)) * np.exp(-14.0 * t) * float(amplitude) * 1.15
    elif preset == "short_click":
        wave = np.sin(phase) * np.exp(-25.0 * t) * float(amplitude) * 1.2
    else:
        # "classic" and "sci_fi"
        wave = np.sin(phase) * float(amplitude)

    fade_samples = max(1, int(round(sample_rate * (0.002 if preset == "short_click" else 0.005))))
    return _apply_edge_fades(wave.astype(np.float32), fade_samples)


def synthesize_chime_pcm(
    cue: str = "wake",
    sample_rate: int = 8000,
    amplitude: float = 0.62,
    preset: str = "classic",
    leading_silence_sec: float = 0.14,
    trailing_silence_sec: float = 0.28,
) -> np.ndarray:
    """Synthesize a crisp multi-tone chime preset as int16 mono PCM with raised-cosine edge fades."""
    norm_preset = preset if preset in VALID_BEEP_PRESETS else "classic"
    if norm_preset == "silent":
        return np.zeros(0, dtype=np.int16)

    cue_map = _PRESET_NOTE_SPECS.get(norm_preset, _PRESET_NOTE_SPECS["classic"])
    segments = cue_map.get(cue, cue_map["wake"])
    parts: list[np.ndarray] = []
    if leading_silence_sec > 0:
        parts.append(np.zeros(max(1, int(round(sample_rate * leading_silence_sec))), dtype=np.float32))
    parts.extend(
        _render_tone_segment(f_start, f_end, dur_sec, sample_rate, amplitude, norm_preset)
        for f_start, f_end, dur_sec in segments
    )
    if trailing_silence_sec > 0:
        parts.append(np.zeros(max(1, int(round(sample_rate * trailing_silence_sec))), dtype=np.float32))
    joined = np.concatenate(parts)
    clipped = np.clip(joined * 32767.0, -32768.0, 32767.0)
    return clipped.astype(np.int16)


def encode_ulaw(pcm_int16: np.ndarray) -> bytes:
    """Encode signed 16-bit PCM samples to standard ITU-T G.711 mu-law."""
    samples = np.asarray(pcm_int16, dtype=np.int32)
    sign = np.where(samples < 0, 0x80, 0x00)
    mag = np.abs(samples)
    mag = np.minimum(mag, 32635) + 0x84

    exponent = np.zeros_like(mag)
    for exp_idx in range(7, 0, -1):
        threshold = 1 << (exp_idx + 7)
        mask = (exponent == 0) & (mag >= threshold)
        exponent = np.where(mask, exp_idx, exponent)

    mantissa = (mag >> (exponent + 3)) & 0x0F
    encoded = (~(sign | (exponent << 4) | mantissa)) & 0xFF
    return encoded.astype(np.uint8).tobytes()


def encode_alaw(pcm_int16: np.ndarray) -> bytes:
    """Encode signed 16-bit PCM samples to standard ITU-T G.711 A-law."""
    samples = np.asarray(pcm_int16, dtype=np.int32)
    sign = np.where(samples >= 0, 0x80, 0x00)
    mag = np.where(samples < 0, -samples - 1, samples)
    mag = np.minimum(mag, 32767)

    exponent = np.zeros_like(mag)
    for exp_idx in range(7, 0, -1):
        threshold = 1 << (exp_idx + 7)
        mask = (exponent == 0) & (mag >= threshold)
        exponent = np.where(mask, exp_idx, exponent)

    shift = np.where(exponent == 0, 4, exponent + 3)
    mantissa = (mag >> shift) & 0x0F
    encoded = (sign | (exponent << 4) | mantissa) ^ 0x55
    return encoded.astype(np.uint8).tobytes()


def encode_l16_be(pcm_int16: np.ndarray) -> bytes:
    """Encode signed 16-bit PCM samples as big-endian L16 RTP payload."""
    return np.asarray(pcm_int16, dtype=">i2").tobytes()


def parse_backchannel_sdp(sdp: str, base_url: str) -> dict[str, Any] | None:
    """
    Parse an RTSP SDP response and return the ONVIF audio backchannel track
    (an `m=audio` section containing `a=sendonly`), preferring PCMU -> PCMA -> L16.
    """
    sections: list[list[str]] = []
    current: list[str] | None = None
    for raw_line in sdp.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("m="):
            current = [line]
            sections.append(current)
        elif current is not None:
            current.append(line)

    for sec in sections:
        m_line = sec[0]
        if not m_line.startswith("m=audio "):
            continue
        parts = m_line.split()
        if len(parts) < 4:
            continue
        pts = parts[3:]
        is_sendonly = any(line.lower() == "a=sendonly" for line in sec[1:])
        if not is_sendonly:
            continue

        control_attr: str | None = None
        rtpmap: dict[str, tuple[str, int]] = {}
        for line in sec[1:]:
            lower = line.lower()
            if lower.startswith("a=control:"):
                control_attr = line.split(":", 1)[1].strip()
            elif lower.startswith("a=rtpmap:"):
                rest = line.split(":", 1)[1].strip()
                sp = rest.split(None, 1)
                if len(sp) == 2:
                    pt_str, enc = sp
                    enc_parts = enc.split("/")
                    codec_name = enc_parts[0].upper()
                    try:
                        rate = int(enc_parts[1]) if len(enc_parts) > 1 else 8000
                    except ValueError:
                        rate = 8000
                    rtpmap[pt_str] = (codec_name, rate)

        # Default static payload types if rtpmap omits them
        if "0" in pts and "0" not in rtpmap:
            rtpmap["0"] = ("PCMU", 8000)
        if "8" in pts and "8" not in rtpmap:
            rtpmap["8"] = ("PCMA", 8000)

        chosen_pt: int | None = None
        chosen_codec: str | None = None
        chosen_rate = 8000
        for preferred in ("PCMU", "PCMA", "L16"):
            for pt_str in pts:
                info = rtpmap.get(pt_str)
                if info and info[0] == preferred:
                    try:
                        chosen_pt = int(pt_str)
                    except ValueError:
                        continue
                    chosen_codec = info[0]
                    chosen_rate = info[1]
                    break
            if chosen_pt is not None:
                break

        if chosen_pt is None or chosen_codec is None:
            continue

        if control_attr and control_attr != "*":
            if control_attr.lower().startswith("rtsp://") or control_attr.lower().startswith("rtsps://"):
                control_url = control_attr
            else:
                base_slash = base_url if base_url.endswith("/") else f"{base_url}/"
                control_url = urljoin(base_slash, control_attr.lstrip("/"))
        else:
            control_url = base_url

        return {
            "controlUrl": control_url,
            "payloadType": chosen_pt,
            "codec": chosen_codec,
            "sampleRate": chosen_rate,
        }

    return None


def parse_interleaved_channel(transport_header: str) -> int:
    """Extract the RTP interleaved TCP channel from a SETUP Transport header (defaults to 0)."""
    if not transport_header:
        return 0
    match = re.search(r"interleaved=(\d+)(?:-\d+)?", transport_header, flags=re.IGNORECASE)
    if not match:
        return 0
    try:
        return max(0, min(255, int(match.group(1))))
    except ValueError:
        return 0


def _parse_digest_params(header_val: str) -> dict[str, str]:
    params: dict[str, str] = {}
    for match in re.finditer(r'([a-zA-Z0-9_-]+)=("([^"]*)"|([^,\s]+))', header_val):
        key = match.group(1).lower()
        val = match.group(3) if match.group(3) is not None else (match.group(4) or "")
        params[key] = val
    return params


def _build_auth_header(
    method: str,
    uri: str,
    username: str,
    password: str,
    www_auth: str,
    nc: int = 1,
    cnonce: str = "smartlytze01",
) -> str | None:
    if not www_auth:
        return None
    lower = www_auth.lower()
    if lower.startswith("digest "):
        params = _parse_digest_params(www_auth[7:])
        realm = params.get("realm", "")
        nonce = params.get("nonce", "")
        qop = params.get("qop", "")
        ha1 = hashlib.md5(f"{username}:{realm}:{password}".encode("utf-8")).hexdigest()
        ha2 = hashlib.md5(f"{method}:{uri}".encode("utf-8")).hexdigest()
        if "auth" in [q.strip().lower() for q in qop.split(",") if q.strip()]:
            nc_hex = f"{max(1, int(nc)):08x}"
            resp = hashlib.md5(f"{ha1}:{nonce}:{nc_hex}:{cnonce}:auth:{ha2}".encode("utf-8")).hexdigest()
            return (
                f'Digest username="{username}", realm="{realm}", nonce="{nonce}", '
                f'uri="{uri}", response="{resp}", qop=auth, nc={nc_hex}, cnonce="{cnonce}"'
            )
        resp = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode("utf-8")).hexdigest()
        return (
            f'Digest username="{username}", realm="{realm}", nonce="{nonce}", '
            f'uri="{uri}", response="{resp}"'
        )
    if lower.startswith("basic "):
        token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
        return f"Basic {token}"
    return None


class _RtspClient:
    def __init__(self, sock: socket.socket, username: str, password: str):
        self.sock = sock
        self.username = username
        self.password = password
        self.cseq = 0
        self.buf = bytearray()
        self.www_auth = ""
        self.nc = 0
        self.cnonce = f"{random.getrandbits(32):08x}"

    def _read_more(self) -> bytes:
        chunk = self.sock.recv(4096)
        if not chunk:
            raise ConnectionError("RTSP server closed connection")
        self.buf.extend(chunk)
        return chunk

    def _read_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            self._read_more()
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def _read_rtsp_response(self) -> tuple[int, dict[str, str], str]:
        while True:
            # Skip any interleaved RTP/RTCP packets that might precede a response
            while len(self.buf) >= 1 and self.buf[0] == 0x24:  # '$'
                while len(self.buf) < 4:
                    self._read_more()
                pkt_len = struct.unpack("!H", self.buf[2:4])[0]
                del self.buf[:4]
                self._read_exact(pkt_len)

            sep_idx = self.buf.find(b"\r\n\r\n")
            if sep_idx != -1:
                header_bytes = bytes(self.buf[:sep_idx])
                del self.buf[: sep_idx + 4]
                break
            self._read_more()

        header_text = header_bytes.decode("utf-8", errors="replace")
        lines = header_text.split("\r\n")
        status_parts = lines[0].split(None, 2)
        status_code = int(status_parts[1]) if len(status_parts) >= 2 else 0
        headers: dict[str, str] = {}
        for ln in lines[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        content_len = 0
        if "content-length" in headers:
            try:
                content_len = max(0, int(headers["content-length"]))
            except ValueError:
                content_len = 0
        body = self._read_exact(content_len).decode("utf-8", errors="replace") if content_len > 0 else ""
        return status_code, headers, body

    def request(
        self,
        method: str,
        url: str,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], str]:
        for attempt in range(2):
            self.cseq += 1
            lines = [f"{method} {url} RTSP/1.0", f"CSeq: {self.cseq}", "User-Agent: SmartLytze/0.2"]
            if extra_headers:
                for k, v in extra_headers.items():
                    lines.append(f"{k}: {v}")
            if self.www_auth and self.username:
                self.nc += 1
                auth_val = _build_auth_header(
                    method,
                    url,
                    self.username,
                    self.password,
                    self.www_auth,
                    nc=self.nc,
                    cnonce=self.cnonce,
                )
                if auth_val:
                    lines.append(f"Authorization: {auth_val}")
            payload = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")
            self.sock.sendall(payload)
            status, headers, body = self._read_rtsp_response()
            if status == 401 and attempt == 0 and "www-authenticate" in headers and self.username:
                self.www_auth = headers["www-authenticate"]
                self.nc = 0
                continue
            return status, headers, body
        return 401, {}, ""


def play_rtsp_backchannel_chime(
    stream_url: str,
    cue: str = "wake",
    timeout_sec: float = 3.0,
    preset: str = "classic",
) -> dict[str, Any]:
    """
    Play a synthesized chime on an ONVIF/RTSP backchannel-capable camera (e.g. Wyze Thingino)
    using TCP interleaved RTP packets.
    """
    norm_preset = preset if preset in VALID_BEEP_PRESETS else "classic"
    if norm_preset == "silent":
        return {"ok": True, "cue": cue, "preset": "silent", "skipped": True}

    url_err = validate_stream_url("rtsp", stream_url)
    if url_err:
        return {"ok": False, "cue": cue, "preset": norm_preset, "error": url_err, "retryable": False}

    parsed = urlparse(stream_url.strip())
    if parsed.scheme.lower() != "rtsp":
        return {
            "ok": False,
            "cue": cue,
            "preset": norm_preset,
            "error": "Backchannel speaker requires an rtsp:// URL",
            "retryable": False,
        }

    host = parsed.hostname
    if not host:
        return {"ok": False, "cue": cue, "preset": norm_preset, "error": "Invalid RTSP host", "retryable": False}
    port = parsed.port or 554
    username = parsed.username or ""
    password = parsed.password or ""
    clean_path = parsed.path or "/"
    if parsed.query:
        clean_path = f"{clean_path}?{parsed.query}"
    base_url = f"rtsp://{host}:{port}{clean_path}"

    sock: socket.socket | None = None
    client: _RtspClient | None = None
    session_id = ""
    try:
        sock = socket.create_connection((host, port), timeout=timeout_sec)
        sock.settimeout(timeout_sec)
        client = _RtspClient(sock, username, password)

        st, hdrs, sdp = client.request(
            "DESCRIBE",
            base_url,
            {
                "Accept": "application/sdp",
                "Require": "www.onvif.org/ver20/backchannel",
            },
        )
        if st != 200:
            return {
                "ok": False,
                "cue": cue,
                "preset": norm_preset,
                "error": f"RTSP DESCRIBE returned {st} (camera may not support ONVIF audio backchannel)",
                "retryable": st in (453, 500, 503),
            }

        track = parse_backchannel_sdp(sdp, hdrs.get("content-base") or base_url)
        if not track:
            return {
                "ok": False,
                "cue": cue,
                "preset": norm_preset,
                "error": "Camera did not advertise an ONVIF/RTSP audio backchannel (a=sendonly)",
                "retryable": False,
            }

        st, hdrs, _ = client.request(
            "SETUP",
            track["controlUrl"],
            {
                "Transport": "RTP/AVP/TCP;unicast;interleaved=0-1",
                "Require": "www.onvif.org/ver20/backchannel",
            },
        )
        if st != 200 or "session" not in hdrs:
            return {
                "ok": False,
                "cue": cue,
                "preset": norm_preset,
                "error": f"RTSP SETUP failed (HTTP {st})",
                "retryable": st in (453, 500, 503),
            }

        rtp_channel = parse_interleaved_channel(hdrs.get("transport", ""))
        session_id = hdrs["session"].split(";", 1)[0].strip()
        st, _, _ = client.request(
            "PLAY",
            base_url,
            {
                "Session": session_id,
                "Require": "www.onvif.org/ver20/backchannel",
            },
        )
        if st != 200:
            return {
                "ok": False,
                "cue": cue,
                "preset": norm_preset,
                "error": f"RTSP PLAY failed (HTTP {st})",
                "retryable": st in (453, 500, 503),
            }

        sample_rate = int(track["sampleRate"])
        codec = str(track["codec"])
        pt = int(track["payloadType"])

        pcm = synthesize_chime_pcm(cue=cue, sample_rate=sample_rate, preset=norm_preset)
        frame_samples = max(80, int(round(sample_rate * 0.02)))  # 20 ms RTP frames
        frame_dur = frame_samples / float(sample_rate)
        seq = random.randint(1, 30000)
        timestamp = random.randint(0, 100000)
        ssrc = random.getrandbits(32)

        t_start = time.monotonic()
        frames_sent = 0
        for start in range(0, len(pcm), frame_samples):
            chunk = pcm[start : start + frame_samples]
            if len(chunk) < frame_samples:
                chunk = np.pad(chunk, (0, frame_samples - len(chunk)))

            if codec == "PCMU":
                payload = encode_ulaw(chunk)
            elif codec == "PCMA":
                payload = encode_alaw(chunk)
            else:
                payload = encode_l16_be(chunk)

            # Marker bit set on first frame of talkspurt so receiver resets jitter buffer
            pt_byte = ((0x80 if frames_sent == 0 else 0x00) | (pt & 0x7F))
            rtp_hdr = struct.pack("!BBHII", 0x80, pt_byte, seq & 0xFFFF, timestamp & 0xFFFFFFFF, ssrc)
            rtp_pkt = rtp_hdr + payload
            interleaved = struct.pack("!BBH", 0x24, rtp_channel, len(rtp_pkt)) + rtp_pkt
            sock.sendall(interleaved)
            seq += 1
            timestamp += frame_samples
            frames_sent += 1

            target_time = t_start + frames_sent * frame_dur
            delay = target_time - time.monotonic()
            if delay > 0:
                time.sleep(delay)

        # Allow hardware DAC/jitter FIFO to finish playing before TEARDOWN closes speaker
        time.sleep(0.15)

        return {
            "ok": True,
            "cue": cue,
            "preset": norm_preset,
            "codec": codec,
            "sampleRate": sample_rate,
            "framesSent": frames_sent,
        }
    except Exception as exc:
        return {
            "ok": False,
            "cue": cue,
            "preset": norm_preset,
            "error": redact_stream_credentials(str(exc)),
            "retryable": True,
        }
    finally:
        if client is not None and session_id:
            try:
                client.request("TEARDOWN", base_url, {"Session": session_id})
            except Exception:
                pass
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass


class CameraSpeakerController:
    """Serializes per-camera RTSP backchannel chimes and triggers mic mute callbacks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cam_locks: dict[str, threading.Lock] = {}
        self._last_done_ts: dict[str, float] = {}

    def _get_lock(self, camera_id: str) -> threading.Lock:
        with self._lock:
            lock = self._cam_locks.get(camera_id)
            if lock is None:
                lock = threading.Lock()
                self._cam_locks[camera_id] = lock
            return lock

    def play_sync(
        self,
        camera_id: str,
        stream_url: str | None,
        cue: str = "wake",
        before_play_cb: Callable[[], None] | None = None,
        preset: str = "classic",
    ) -> dict[str, Any]:
        norm_preset = preset if preset in VALID_BEEP_PRESETS else "classic"
        if norm_preset == "silent":
            return {"ok": True, "cue": cue, "preset": "silent", "skipped": True}
        if not stream_url:
            return {"ok": False, "cue": cue, "preset": norm_preset, "error": "Camera has no RTSP stream URL"}
        cam_lock = self._get_lock(camera_id)
        with cam_lock:
            try:
                last_ts = self._last_done_ts.get(camera_id, 0.0)
                cooldown_rem = 0.28 - (time.monotonic() - last_ts)
                if cooldown_rem > 0:
                    time.sleep(cooldown_rem)

                if before_play_cb is not None:
                    try:
                        before_play_cb()
                    except Exception:
                        pass

                res = play_rtsp_backchannel_chime(stream_url, cue=cue, preset=norm_preset)
                if not res.get("ok") and res.get("retryable"):
                    time.sleep(0.28)
                    if before_play_cb is not None:
                        try:
                            before_play_cb()
                        except Exception:
                            pass
                    res = play_rtsp_backchannel_chime(stream_url, cue=cue, preset=norm_preset)

                if not res.get("ok"):
                    logger.warning("Camera speaker %s (%s) failed: %s", camera_id, cue, res.get("error"))
                return res
            finally:
                self._last_done_ts[camera_id] = time.monotonic()

    def play_async(
        self,
        camera_id: str,
        stream_url: str | None,
        cue: str = "wake",
        before_play_cb: Callable[[], None] | None = None,
        preset: str = "classic",
    ) -> None:
        if preset == "silent" or not stream_url:
            return
        threading.Thread(
            target=self.play_sync,
            args=(camera_id, stream_url, cue, before_play_cb, preset),
            name=f"speaker-{camera_id}-{cue}",
            daemon=True,
        ).start()

"""
run_camera.py
-------------
Live salt / sulfate detection on a marine battery using a CSI camera or USB
webcam. Optional ThingsBoard MQTT mode accepts capture requests and reports
inspection results.

On the Pi we use Picamera2 (libcamera) for the CSI port. On a development
machine without picamera2 the script automatically falls back to OpenCV
VideoCapture (a USB webcam).

HTTP MJPEG stream:
    http://<Pi-IP>:5800/stream     — MJPEG stream (use in Electron app)
    http://<Pi-IP>:5800/snapshot   — single JPEG frame
    http://<Pi-IP>:5800/status     — JSON detection status

Hotkeys (GUI mode):
    q  - quit
    s  - save a snapshot to snapshots/
"""

from __future__ import annotations

import argparse
import os
import threading
import time
from datetime import datetime, timedelta, timezone
import json
import socket
import sys

import cv2
import numpy as np

from detect_salt import SaltDetector
from inspection_mqtt import InspectionMqttBridge
from image_telemetry import encode_jpeg_data_uri

WINDOW = "Salt Detector - Battery"
SNAPSHOT_DIR = "snapshots"
STREAM_PORT = 5800
CAMERA_INSPECTION_VERSION = "inspection-flow-v7"
LOCAL_TZ = timezone(timedelta(hours=7))
INSPECTION_SETTLE_SECONDS = 5.0
INSPECTION_SAMPLE_INTERVAL_SECONDS = 0.5
INSPECTION_SAMPLE_COUNT = 5
INSPECTION_SALT_VOTES_REQUIRED = 3

# ---------------------------------------------------------------------------
# Shared state between camera thread and HTTP server
# ---------------------------------------------------------------------------
_shared_lock   = threading.Lock()
_latest_jpeg   = b''          # latest annotated JPEG for streaming
_latest_status = {}           # latest detection result dict

# Event to wake up stream threads immediately when a new frame arrives
_new_frame_event = threading.Event()


def _get_lan_ip() -> str:
    """Best-effort LAN IP detection for user-facing stream URL logs."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def _filename_coordinate(value: float) -> str:
    rounded = round(value)
    text = str(rounded) if abs(value - rounded) < 1e-6 else f"{value:.2f}"
    return text.replace(".", "p")


def _save_inspection_salt(frame: np.ndarray,
                          x_mm: float,
                          y_mm: float) -> str:
    timestamp = datetime.now(LOCAL_TZ).strftime("%d_%m_%Y_%H%M%S")
    stem = (
        f"Salt_{_filename_coordinate(x_mm)}_"
        f"{_filename_coordinate(y_mm)}_{timestamp}"
    )
    filename = f"{stem}.jpg"
    suffix = 1
    while os.path.exists(os.path.join(SNAPSHOT_DIR, filename)):
        filename = f"{stem}_{suffix:02d}.jpg"
        suffix += 1

    image_path = os.path.join(SNAPSHOT_DIR, filename)
    if not cv2.imwrite(image_path, frame):
        raise OSError(f"Could not save salt capture: {image_path}")
    return filename


def _select_stable_inspection(
    samples: list[tuple[np.ndarray, dict]],
) -> tuple[np.ndarray, dict]:
    salt_samples = [
        sample for sample in samples if bool(sample[1]["has_salt"])
    ]
    has_salt = len(salt_samples) >= INSPECTION_SALT_VOTES_REQUIRED
    matching_samples = (
        salt_samples
        if has_salt
        else [sample for sample in samples if not bool(sample[1]["has_salt"])]
    )
    selected_frame, selected_result = (
        max(matching_samples, key=lambda sample: sample[1]["margin"])
        if has_salt
        else min(matching_samples, key=lambda sample: sample[1]["margin"])
    )
    stable_result = dict(selected_result)
    stable_result["has_salt"] = has_salt
    stable_result["inspection_salt_votes"] = len(salt_samples)
    stable_result["inspection_sample_count"] = len(samples)
    return selected_frame, stable_result


# ---------------------------------------------------------------------------
# Camera abstraction
# ---------------------------------------------------------------------------
class CsiCamera:
    """Picamera2 (CSI) or OpenCV webcam with first-frame validation."""

    def __init__(self, width: int = 1280, height: int = 720,
                 prefer_csi: bool = True, camera_index: int = 0):
        self.width = width
        self.height = height
        self._picam = None
        self._cap = None
        self._first_frame = None
        self._read_failure_reported = False
        if prefer_csi and self._try_picamera2():
            return
        self._open_videocapture(camera_index)

    def _try_picamera2(self) -> bool:
        try:
            from picamera2 import Picamera2  # type: ignore
        except Exception as e:
            print(f"[i] Picamera2 not available ({e}). "
                  "Falling back to OpenCV VideoCapture.")
            return False
        try:
            picam = Picamera2()
            config = picam.create_preview_configuration(
                main={"size": (self.width, self.height), "format": "RGB888"}
            )
            picam.configure(config)
            picam.start()
            time.sleep(1.0)  # let AWB / AE settle
            self._picam = picam
            print("[i] Using Picamera2 (CSI).")
            return True
        except Exception as e:
            print(f"[!] Failed to start Picamera2 ({e}). "
                  "Falling back to OpenCV VideoCapture.")
            return False

    def _open_videocapture(self, camera_index: int) -> None:
        if sys.platform.startswith("linux"):
            cap = cv2.VideoCapture(camera_index, cv2.CAP_V4L2)
        else:
            cap = cv2.VideoCapture(camera_index)
        if not cap.isOpened():
            cap.release()
            raise RuntimeError(
                f"Could not open webcam index {camera_index}. "
                "Check the camera index and that no other process is using it."
            )
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.width)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.height)

        for _ in range(10):
            ok, frame = cap.read()
            if ok and frame is not None:
                self._first_frame = frame
                break
            time.sleep(0.1)
        else:
            cap.release()
            raise RuntimeError(
                f"Webcam index {camera_index} opened but returned no frames. "
                "Check /dev/video* permissions, camera selection, and whether "
                "another process is using the webcam."
            )

        self._cap = cap
        backend = "V4L2" if sys.platform.startswith("linux") else "default"
        print(
            f"[i] Using OpenCV VideoCapture({camera_index}, backend={backend}); "
            "first frame received."
        )

    def read(self) -> np.ndarray | None:
        if self._picam is not None:
            rgb = self._picam.capture_array()
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        if self._first_frame is not None:
            frame = self._first_frame
            self._first_frame = None
            return frame
        ok, frame = self._cap.read()
        if ok and frame is not None:
            if self._read_failure_reported:
                print("[camera] frame capture recovered.", flush=True)
                self._read_failure_reported = False
            return frame
        if not self._read_failure_reported:
            print("[camera] webcam stopped returning frames; waiting for recovery.",
                  flush=True)
            self._read_failure_reported = True
        time.sleep(0.05)
        return None

    def release(self) -> None:
        if self._picam is not None:
            try:
                self._picam.stop()
            except Exception:
                pass
        if self._cap is not None:
            self._cap.release()


def _inspect_stable_capture(
    camera: CsiCamera,
    detector: SaltDetector,
) -> tuple[np.ndarray, dict]:
    print(
        f"[inspection] waiting {INSPECTION_SETTLE_SECONDS:.1f}s for "
        "camera and robot to settle before sampling.",
        flush=True,
    )
    time.sleep(INSPECTION_SETTLE_SECONDS)

    samples: list[tuple[np.ndarray, dict]] = []
    for index in range(INSPECTION_SAMPLE_COUNT):
        frame = camera.read()
        while frame is None:
            frame = camera.read()

        result = detector.predict(frame)
        samples.append((frame, result))
        print(
            f"[inspection] sample={index + 1}/{INSPECTION_SAMPLE_COUNT} "
            f"result={'SALT' if result['has_salt'] else 'CLEAN'} "
            f"margin={result['margin']:+.3f} cv={result['cv_ratio']:.3f}",
            flush=True,
        )
        if index + 1 < INSPECTION_SAMPLE_COUNT:
            time.sleep(INSPECTION_SAMPLE_INTERVAL_SECONDS)

    frame, result = _select_stable_inspection(samples)
    print(
        f"[inspection] stable result="
        f"{'SALT' if result['has_salt'] else 'CLEAN'} "
        f"salt_votes={result['inspection_salt_votes']}/"
        f"{result['inspection_sample_count']}",
        flush=True,
    )
    return frame, result


# ---------------------------------------------------------------------------
# MJPEG HTTP server
# ---------------------------------------------------------------------------
def _handle_stream(conn: socket.socket) -> None:
    """Send MJPEG multipart stream to one connected client via raw socket."""
    try:
        conn.sendall(
            b'HTTP/1.1 200 OK\r\n'
            b'Content-Type: multipart/x-mixed-replace; boundary=mjpegframe\r\n'
            b'Cache-Control: no-cache, no-store, must-revalidate\r\n'
            b'Pragma: no-cache\r\n'
            b'Access-Control-Allow-Origin: *\r\n'
            b'Connection: close\r\n'
            b'\r\n'
        )
        while True:
            # Wait up to 1 s for a new frame (avoids busy-spin)
            _new_frame_event.wait(timeout=1.0)
            with _shared_lock:
                data = _latest_jpeg
            if not data:
                continue
            chunk = (
                b'--mjpegframe\r\n'
                b'Content-Type: image/jpeg\r\n'
                b'Content-Length: ' + str(len(data)).encode() + b'\r\n\r\n'
                + data + b'\r\n'
            )
            conn.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def _handle_once(conn: socket.socket, request_line: str, path: str) -> None:
    """Handle single-request endpoints: /snapshot and /status."""
    cors = b'Access-Control-Allow-Origin: *\r\n'
    if path == '/snapshot':
        with _shared_lock:
            data = _latest_jpeg
        if not data:
            conn.sendall(b'HTTP/1.1 503 Not Ready\r\n' + cors + b'\r\n')
        else:
            conn.sendall(
                b'HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\n'
                + cors
                + b'Content-Length: ' + str(len(data)).encode() + b'\r\n\r\n'
                + data
            )
    elif path == '/status':
        with _shared_lock:
            payload = dict(_latest_status)
        body = json.dumps(payload).encode()
        conn.sendall(
            b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n'
            + cors
            + b'Content-Length: ' + str(len(body)).encode() + b'\r\n\r\n'
            + body
        )
    else:
        conn.sendall(b'HTTP/1.1 404 Not Found\r\n' + cors + b'\r\n')
    try:
        conn.close()
    except OSError:
        pass


def _client_worker(conn: socket.socket) -> None:
    """Parse the first HTTP request line then dispatch."""
    try:
        conn.settimeout(5.0)
        buf = b''
        while b'\r\n' not in buf and len(buf) < 512:
            chunk = conn.recv(512)
            if not chunk:
                break
            buf += chunk
        conn.settimeout(None)
        line = buf.split(b'\r\n')[0].decode(errors='replace')
        parts = line.split()
        path = parts[1] if len(parts) >= 2 else '/'
        # strip query string
        path = path.split('?')[0]
    except OSError:
        conn.close()
        return

    if path == '/stream':
        _handle_stream(conn)
    else:
        _handle_once(conn, line, path)


def _start_stream_server(port: int = STREAM_PORT) -> None:
    """Accept loop — each client runs in its own daemon thread."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('0.0.0.0', port))
    srv.listen(8)
    lan_ip = _get_lan_ip()
    print(f'[stream] MJPEG server listening on  http://0.0.0.0:{port}/stream',
          flush=True)
    print(f'[stream] Open from other devices: http://{lan_ip}:{port}/stream',
          flush=True)
    while True:
        try:
            conn, _ = srv.accept()
            t = threading.Thread(target=_client_worker, args=(conn,),
                                 daemon=True)
            t.start()
        except OSError:
            break


# ---------------------------------------------------------------------------
# UI overlay
# ---------------------------------------------------------------------------
def draw_overlay(frame: np.ndarray, result: dict, fps: float) -> np.ndarray:
    out = frame.copy()
    h, w = out.shape[:2]

    has_salt = result["has_salt"]
    conf = result["confidence"]
    color = (0, 0, 255) if has_salt else (0, 200, 0)
    label = "SALT DETECTED" if has_salt else "CLEAN"

    cv2.rectangle(out, (0, 0), (w - 1, h - 1), color, 6)

    # Bounding boxes around suspected salt regions
    for box in result.get("boxes", []):
        x, y, bw, bh, area_ratio = box
        cv2.rectangle(out, (x, y), (x + bw, y + bh), (0, 0, 255), 2)
        tag = f"salt {area_ratio*100:.1f}%"
        (tw, th), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)
        ty = max(0, y - 6)
        cv2.rectangle(out, (x, ty - th - 4), (x + tw + 6, ty), (0, 0, 255), -1)
        cv2.putText(out, tag, (x + 3, ty - 3),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 255, 255), 1)

    panel = np.zeros((110, w, 3), dtype=np.uint8)
    cv2.putText(panel, f"{label}  ({conf*100:.1f}%)",
                (15, 45), cv2.FONT_HERSHEY_SIMPLEX, 1.2, color, 3)
    cv2.putText(panel,
                f"salt_sim: {result['salt_sim']:.2f}  "
                f"clean_sim: {result['clean_sim']:.2f}  "
                f"margin: {result['margin']:+.3f}  "
                f"cv: {result['cv_ratio']*100:.1f}%  "
                f"FPS: {fps:.1f}",
                (15, 85), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (240, 240, 240), 1)

    return np.vstack([panel, out])


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Salt detection with CSI/USB camera and optional ThingsBoard MQTT."
    )
    p.add_argument("--prototypes", default="prototypes.npz")
    p.add_argument("--model", default=os.path.join("model",
                                                   "mobilenetv2-12.onnx"))
    p.add_argument("--width", type=int, default=1280)
    p.add_argument("--height", type=int, default=720)
    p.add_argument("--infer-every", type=int, default=5,
                   help="Run inference every N frames (smoother preview).")
    p.add_argument("--headless", action="store_true",
                   help="No GUI window. Print results to stdout, save "
                        "snapshots when salt is detected.")
    p.add_argument("--no-csi", action="store_true",
                   help="Skip Picamera2 and use OpenCV VideoCapture only.")
    p.add_argument("--camera-index", type=int, default=0,
                   help="OpenCV webcam index when using --no-csi (default: 0).")
    p.add_argument("--stream-port", type=int, default=STREAM_PORT,
                   help=f"Port for the MJPEG HTTP stream (default {STREAM_PORT}).")
    p.add_argument("--tb-mqtt", action="store_true",
                   help="Receive camera capture requests from ThingsBoard MQTT/TLS.")
    p.add_argument("--tb-host", default=os.getenv(
        "TB_MQTT_HOST", "mqtt.eu.thingsboard.cloud"))
    p.add_argument("--tb-port", type=int, default=8883)
    p.add_argument("--tb-ca", default=os.getenv("TB_MQTT_CA_FILE"),
                   help="Optional trusted CA bundle for the ThingsBoard MQTT TLS certificate.")
    return p.parse_args()


def main() -> None:
    global _latest_jpeg

    args = parse_args()
    print(f"[i] run_camera.py {CAMERA_INSPECTION_VERSION}", flush=True)
    os.makedirs(SNAPSHOT_DIR, exist_ok=True)

    # Start MJPEG HTTP server in a daemon thread
    t = threading.Thread(target=_start_stream_server,
                         args=(args.stream_port,), daemon=True)
    t.start()

    print("[i] Loading model and prototypes...")
    detector = SaltDetector(prototypes_path=args.prototypes,
                            model_path=args.model)

    tb_bridge = None
    if args.tb_mqtt:
        tb_bridge = InspectionMqttBridge(
            host=args.tb_host,
            port=args.tb_port,
            access_token=os.getenv("TB_DEVICE_ACCESS_TOKEN", ""),
            ca_file=args.tb_ca,
        )
        print(
            "[i] SALT images will be embedded in ThingsBoard telemetry "
            "after size-limited JPEG compression.",
            flush=True,
        )

    cam = CsiCamera(width=args.width, height=args.height,
                    prefer_csi=not args.no_csi,
                    camera_index=args.camera_index)
    if not args.headless:
        cv2.namedWindow(WINDOW, cv2.WINDOW_NORMAL)

    last_result: dict = {
        "has_salt": False, "confidence": 0.0,
        "salt_sim": 0.0, "clean_sim": 0.0, "margin": 0.0,
        "cv_ratio": 0.0,
        "best_salt_match": "-", "best_clean_match": "-",
    }
    last_alert_time = 0.0
    ALERT_COOLDOWN_S = 5.0

    frame_idx = 0
    t0 = time.time()
    fps = 0.0

    try:
        if tb_bridge is not None:
            tb_bridge.start()

        while True:
            frame = cam.read()
            if frame is None:
                continue

            capture_request = (
                tb_bridge.next_capture_request() if tb_bridge is not None else None
            )
            if capture_request is not None:
                frame, last_result = _inspect_stable_capture(cam, detector)
                image_name = None
                image_data_uri = None
                image_delivery_status = "NOT_SALT"
                if last_result["has_salt"]:
                    image_delivery_status = "SAVE_FAILED"
                    try:
                        image_name = _save_inspection_salt(
                            frame,
                            capture_request["x_mm"],
                            capture_request["y_mm"],
                        )
                    except OSError as exc:
                        print(f"[ERROR] could not save salt capture: {exc}",
                              flush=True)
                    else:
                        image_path = os.path.join(SNAPSHOT_DIR, image_name)
                        print(f"[ALERT] salt capture saved={image_path}", flush=True)
                        image_delivery_status = "IMAGE_UNAVAILABLE"
                        try:
                            image_data_uri = encode_jpeg_data_uri(image_path)
                        except (OSError, ValueError) as exc:
                            print(f"[image] could not embed capture: {exc}",
                                  flush=True)
                        else:
                            image_delivery_status = "EMBEDDED"
                            print(
                                "[image] compact JPEG embedded in telemetry "
                                f"({len(image_data_uri)} characters).",
                                flush=True,
                            )

                result_published = False
                try:
                    tb_bridge.complete_capture(
                        capture_request,
                        last_result,
                        image_name,
                        image_data_uri,
                        image_delivery_status,
                    )
                    result_published = True
                except (OSError, RuntimeError) as exc:
                    print(f"[tb-mqtt] failed to publish capture result: {exc}",
                          flush=True)
                print(
                    f"[INSPECTION] {capture_request['request_id']} "
                    f"result={'SALT' if last_result['has_salt'] else 'CLEAN'} "
                    f"confidence={last_result['confidence']:.2f} "
                    f"reported={'yes' if result_published else 'no'}",
                    flush=True,
                )
                with _shared_lock:
                    _latest_status.clear()
                    _latest_status.update({
                        k: (bool(v) if isinstance(v, (bool, np.bool_)) else
                            float(v) if isinstance(v, (float, np.floating)) else v)
                        for k, v in last_result.items()
                        if k != 'boxes'
                    })
            elif frame_idx % args.infer_every == 0:
                last_result = detector.predict(frame)
                # Push detection status to shared state for /status endpoint
                with _shared_lock:
                    _latest_status.clear()
                    _latest_status.update({
                        k: (bool(v) if isinstance(v, (bool, np.bool_)) else
                            float(v) if isinstance(v, (float, np.floating)) else v)
                        for k, v in last_result.items()
                        if k != 'boxes'
                    })

            frame_idx += 1
            if frame_idx % 10 == 0:
                t1 = time.time()
                fps = 10.0 / (t1 - t0)
                t0 = t1

            # Always encode annotated frame for MJPEG stream
            view = draw_overlay(frame, last_result, fps)
            ok, jpeg_buf = cv2.imencode(
                '.jpg', view, [cv2.IMWRITE_JPEG_QUALITY, 75])
            if ok:
                with _shared_lock:
                    _latest_jpeg = jpeg_buf.tobytes()  # type: ignore[attr-defined]
                _new_frame_event.set()
                _new_frame_event.clear()

            if args.headless:
                now = time.time()
                if (tb_bridge is None
                        and last_result["has_salt"]
                        and now - last_alert_time > ALERT_COOLDOWN_S):
                    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
                    fn = os.path.join(SNAPSHOT_DIR, f"{ts}_salt.jpg")
                    cv2.imwrite(fn, frame)
                    print(f"[ALERT] {ts}  conf={last_result['confidence']:.2f}"
                          f"  margin={last_result['margin']:+.2f}"
                          f"  saved={fn}")
                    last_alert_time = now
                time.sleep(0.01)   # avoid pegging CPU on the Pi
            else:
                cv2.imshow(WINDOW, view)
                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    break
                elif key == ord("s"):
                    if last_result["has_salt"]:
                        ts = datetime.now(LOCAL_TZ).strftime("%Y%m%d_%H%M%S")
                        fn = os.path.join(SNAPSHOT_DIR, f"{ts}_salt.jpg")
                        if not cv2.imwrite(fn, frame):
                            raise OSError(f"Could not save salt snapshot: {fn}")
                        print(f"[OK] Salt snapshot saved: {fn}")
                    else:
                        print("[i] CLEAN frame not saved.")
    except KeyboardInterrupt:
        print("\n[i] Interrupted, shutting down.")
    finally:
        cam.release()
        if tb_bridge is not None:
            tb_bridge.close()
        if not args.headless:
            cv2.destroyAllWindows()


if __name__ == "__main__":
    main()

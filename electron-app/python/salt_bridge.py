"""
salt_bridge.py
--------------
Lightweight HTTP server (Flask) that exposes a /detect endpoint.
Receives a base64-encoded JPEG frame, runs SaltDetector, returns JSON.

Run from the *demo/* directory:
    python electron-app/python/salt_bridge.py

Or it is launched automatically by the Electron main process (cwd = demo/).
"""

import base64
import json
import os
import sys

# ── locate the demo/ root so we can import detect_salt ──────────────────────
DEMO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
if DEMO_DIR not in sys.path:
    sys.path.insert(0, DEMO_DIR)

import cv2
import numpy as np
from http.server import BaseHTTPRequestHandler, HTTPServer

try:
    from detect_salt import SaltDetector
except ImportError as exc:
    print(f"[bridge] ERROR: cannot import detect_salt — {exc}", flush=True)
    sys.exit(1)

PORT = 5765

# ── load model once ──────────────────────────────────────────────────────────
print('[bridge] Loading SaltDetector…', flush=True)
try:
    detector = SaltDetector(
        prototypes_path=os.path.join(DEMO_DIR, 'prototypes.npz'),
        model_path=os.path.join(DEMO_DIR, 'model', 'mobilenetv2-12.onnx'),
    )
    print('[bridge] SaltDetector ready.', flush=True)
except Exception as e:
    print(f'[bridge] ERROR loading detector: {e}', flush=True)
    detector = None


# ── HTTP handler ─────────────────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass  # silence access log

    def _send_json(self, code: int, data: dict):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()

    def do_GET(self):
        if self.path == '/health':
            self._send_json(200, {'ready': detector is not None})
        else:
            self._send_json(404, {'error': 'not found'})

    def do_POST(self):
        if self.path != '/detect':
            self._send_json(404, {'error': 'not found'})
            return

        length = int(self.headers.get('Content-Length', 0))
        raw = self.rfile.read(length)

        try:
            payload = json.loads(raw)
            img_b64 = payload['image']
            # strip data-URL prefix if present
            if ',' in img_b64:
                img_b64 = img_b64.split(',', 1)[1]
            img_bytes = base64.b64decode(img_b64)
            nparr = np.frombuffer(img_bytes, np.uint8)
            frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
        except Exception as e:
            self._send_json(400, {'error': f'image decode failed: {e}'})
            return

        if frame is None:
            self._send_json(400, {'error': 'empty frame'})
            return

        if detector is None:
            self._send_json(503, {'error': 'detector not loaded'})
            return

        try:
            result = detector.predict(frame)
            # boxes contain numpy floats — convert for JSON serialisation
            result['boxes'] = [
                [float(v) for v in box] for box in result.get('boxes', [])
            ]
            result['has_salt'] = bool(result['has_salt'])
            self._send_json(200, result)
        except Exception as e:
            self._send_json(500, {'error': str(e)})


# ── entry point ───────────────────────────────────────────────────────────────
if __name__ == '__main__':
    server = HTTPServer(('127.0.0.1', PORT), Handler)
    print(f'[bridge] BRIDGE_READY on port {PORT}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        print('[bridge] stopped', flush=True)

"""MQTT bridge for ThingsBoard-triggered Raspberry Pi inspection captures."""

from __future__ import annotations

import json
import math
import os
import queue
import socket
import ssl
import time
from collections import deque
from typing import Any


class InspectionMqttBridge:
    """Receive capture RPCs and publish each inspection result as telemetry."""

    MAX_REQUEST_AGE_MS = 40_000
    MAX_FUTURE_SKEW_MS = 5_000

    def __init__(
        self,
        host: str,
        port: int,
        access_token: str,
        ca_file: str | None = None,
    ) -> None:
        try:
            import paho.mqtt.client as mqtt
        except ImportError as exc:
            raise RuntimeError(
                "MQTT capture requires paho-mqtt; install requirements.txt"
            ) from exc

        if not access_token:
            raise ValueError("TB_DEVICE_ACCESS_TOKEN must be configured")

        self._requests: queue.Queue[dict[str, Any]] = queue.Queue()
        self._seen_request_ids: set[str] = set()
        self._request_id_order: deque[str] = deque(maxlen=256)
        client_id = os.getenv("TB_MQTT_CLIENT_ID", f"pi-salt-{socket.gethostname()}")
        self._client = mqtt.Client(
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
            client_id=client_id,
            protocol=mqtt.MQTTv311,
        )
        self._client.username_pw_set(access_token)
        tls_context = ssl.create_default_context(cafile=ca_file or None)
        self._client.tls_set_context(tls_context)
        self._client.on_connect = self._on_connect
        self._client.on_message = self._on_message
        self._host = host
        self._port = port

    def start(self) -> None:
        self._client.connect(self._host, self._port, keepalive=60)
        self._client.loop_start()

    def close(self) -> None:
        self._client.disconnect()
        self._client.loop_stop()

    def next_capture_request(self) -> dict[str, Any] | None:
        try:
            return self._requests.get_nowait()
        except queue.Empty:
            return None

    def complete_capture(
        self,
        request: dict[str, Any],
        result: dict[str, Any],
        image_name: str | None,
        image_data_uri: str | None = None,
        image_delivery_status: str = "NOT_APPLICABLE",
    ) -> None:
        has_salt = bool(result["has_salt"])
        request_id = request["request_id"]
        telemetry: dict[str, Any] = {
            "inspection_result_id": request_id,
            "inspection_result": "SALT" if has_salt else "CLEAN",
            "inspection_point": request["point"],
            "inspection_x_mm": request["x_mm"],
            "inspection_y_mm": request["y_mm"],
            "inspection_confidence": float(result["confidence"]),
            "inspection_image_name": image_name or "",
            "inspection_image_status": image_delivery_status,
        }
        if has_salt:
            telemetry["latest_salt_filename"] = image_name or ""
            telemetry["latest_salt_image"] = image_data_uri or ""

        info = self._client.publish(
            "v1/devices/me/telemetry",
            json.dumps(telemetry, separators=(",", ":")),
            qos=1,
        )
        if info.rc != 0:
            raise RuntimeError(f"MQTT telemetry publish failed: rc={info.rc}")
        info.wait_for_publish(timeout=10)
        if not info.is_published():
            raise RuntimeError("MQTT telemetry publish timed out")

        rpc_response = {
            "ok": True,
            "request_id": request_id,
            "has_salt": has_salt,
            "result": telemetry["inspection_result"],
            "image_name": image_name or "",
        }
        response_topic = request["response_topic"]
        response_info = self._client.publish(
            response_topic,
            json.dumps(rpc_response, separators=(",", ":")),
            qos=1,
        )
        if response_info.rc != 0:
            raise RuntimeError(f"MQTT RPC response failed: rc={response_info.rc}")
        response_info.wait_for_publish(timeout=10)
        if not response_info.is_published():
            raise RuntimeError("MQTT RPC response timed out")

    def _on_connect(self, client: Any, userdata: Any, flags: Any, reason_code: Any, properties: Any) -> None:
        if reason_code.is_failure:
            print(f"[tb-mqtt] connection rejected: {reason_code}", flush=True)
            return
        client.subscribe("v1/devices/me/rpc/request/+", qos=1)
        print("[tb-mqtt] connected; subscribed to capture RPC", flush=True)

    def _on_message(self, client: Any, userdata: Any, message: Any) -> None:
        try:
            payload = json.loads(message.payload)
            if payload.get("method") != "capture":
                print(f"[tb-mqtt] unsupported RPC method: {payload.get('method')}", flush=True)
                return

            params = payload.get("params")
            if not isinstance(params, dict):
                raise ValueError("capture RPC params must be an object")

            request_id = params.get("request_id")
            point = params.get("point")
            x_mm = params.get("x_mm")
            y_mm = params.get("y_mm")
            requested_at_ms = params.get("requested_at_ms")
            if not isinstance(request_id, str) or not request_id:
                raise ValueError("capture RPC requires a string request_id")
            if point not in ("MANUAL", "AUTO_1", "AUTO_2", "AUTO_3"):
                raise ValueError("capture RPC point is invalid")
            if (
                isinstance(x_mm, bool) or isinstance(y_mm, bool)
                or not isinstance(x_mm, (int, float))
                or not isinstance(y_mm, (int, float))
                or not math.isfinite(x_mm) or not math.isfinite(y_mm)
                or abs(x_mm) > 3000 or abs(y_mm) > 3000
            ):
                raise ValueError("capture RPC requires numeric x_mm and y_mm")
            if (
                isinstance(requested_at_ms, bool)
                or not isinstance(requested_at_ms, (int, float))
                or not math.isfinite(requested_at_ms)
            ):
                raise ValueError("capture RPC requires numeric requested_at_ms")

            age_ms = int(time.time() * 1000) - int(requested_at_ms)
            if age_ms > self.MAX_REQUEST_AGE_MS:
                raise ValueError("capture RPC is stale; robot may have moved")
            if age_ms < -self.MAX_FUTURE_SKEW_MS:
                raise ValueError("capture RPC timestamp is ahead of Pi clock")

            rpc_id = message.topic.rsplit("/", 1)[-1]
            if request_id in self._seen_request_ids:
                print(f"[tb-mqtt] duplicate capture request ignored: {request_id}",
                      flush=True)
                return
            if len(self._request_id_order) == self._request_id_order.maxlen:
                self._seen_request_ids.discard(self._request_id_order[0])
            self._request_id_order.append(request_id)
            self._seen_request_ids.add(request_id)
            self._requests.put({
                "request_id": request_id,
                "point": point,
                "x_mm": float(x_mm),
                "y_mm": float(y_mm),
                "response_topic": f"v1/devices/me/rpc/response/{rpc_id}",
            })
            print(
                f"[tb-mqtt] capture requested: {request_id} {point} "
                f"({x_mm}, {y_mm}) mm",
                flush=True,
            )
        except (json.JSONDecodeError, TypeError, ValueError) as exc:
            print(f"[tb-mqtt] invalid capture RPC: {exc}", flush=True)
            rpc_id = message.topic.rsplit("/", 1)[-1]
            self._client.publish(
                f"v1/devices/me/rpc/response/{rpc_id}",
                json.dumps({"ok": False, "error": str(exc)}),
                qos=1,
            )

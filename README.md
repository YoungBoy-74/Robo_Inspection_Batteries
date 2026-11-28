# Salt / sulfate corrosion detector for marine batteries (Raspberry Pi 4 + CSI camera)

Detects salt and sulfate corrosion on battery terminals and casings on
board ships using a Raspberry Pi 4 with a CSI camera or USB webcam. The
detector uses **few-shot learning** instead of training a CNN from scratch:

1. `train.py` runs every image in `dataset/salt/` and `dataset/clean/`
   through MobileNetV2 (pretrained on ImageNet) with light augmentations
   and stores one mean L2-normalized embedding per image into
   `prototypes.npz`.
2. `run_camera.py` reads frames from a camera, embeds each frame
   and compares it against both prototype banks via cosine similarity.
   The class with the higher similarity wins; an HSV color mask
   (white crystals / cyan-green copper sulfate / yellow crust) is fused
   in as an independent corroboration signal.

## Project layout

```
AI-predict-salt-h2/
├── dataset/
│   ├── salt/      # battery terminals with salt / sulfate corrosion
│   └── clean/     # clean battery terminals (negative samples)
├── detect_salt.py # FeatureExtractor + SaltDetector
├── train.py       # builds prototypes.npz from dataset/
├── run_camera.py  # CSI/USB camera loop + UI overlay (with headless mode)
├── inspection_mqtt.py # ThingsBoard MQTT/TLS capture bridge
├── smoke_test.py  # offline classifier check for the dataset
├── requirements.txt
└── README.md
```

## Install on a development machine (Windows / Linux x86_64)

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python train.py            # builds prototypes.npz
python run_camera.py       # tests with the default USB webcam
```

## Install on Raspberry Pi 4 (Raspberry Pi OS Bookworm 64-bit)

For the CSI camera, enable it and verify it before installing the Python
runtime. This step is not needed for a USB webcam:

```bash
sudo raspi-config           # Interface Options -> Camera -> Enable, then reboot
libcamera-hello -t 2000     # sanity check the camera
```

Install system OpenCV/NumPy so the venv can use the Raspberry Pi OS packages.
Install Picamera2 only when using a CSI camera:

```bash
sudo apt update
sudo apt install -y python3-opencv python3-numpy python3-pip python3-venv
# CSI camera only:
sudo apt install -y python3-picamera2

cd ~/Desktop/New_pro/demo_app
python3 -m venv --system-site-packages .venv
source .venv/bin/activate

python -m pip install 'paho-mqtt>=2.0,<3.0'
python smoke_test.py          # optional offline model/dataset check
```

### Performance tips for Pi 4

- Inference runs every 5 frames by default (`--infer-every 5`) so the
  preview stays smooth. Increase to 10 if CPU is saturated.
- Lower the capture resolution if needed: `--width 640 --height 480`.
- Inference uses the bundled ONNX model through OpenCV DNN on CPU; TensorFlow
  and TFLite are not required by this implementation.
- Make sure the Pi has good cooling during sustained inference.

## Tuning thresholds

Edit `SaltDetector(...)` in `detect_salt.py` or in your own script:

| Parameter | Default | Meaning |
|---|---|---|
| `margin_threshold` | 0.02 | Minimum (salt_sim − clean_sim) to flag salt from AI alone |
| `cv_threshold` | 0.15 | Minimum HSV ratio that may corroborate a borderline AI result |
| `cv_margin_guard` | 0.01 | Minimum AI margin before CV can corroborate |
| `fusion_weight_ai` | 0.9 | Weight of the AI score when calculating confidence |

When you collect more real images on the ship, drop them into the
appropriate `dataset/salt/` or `dataset/clean/` folder and rerun
`python train.py`. No code changes required.

Run `python smoke_test.py` from this folder to check readable `.jpg`, `.jpeg`,
and `.png` dataset images. Unreadable files are reported and skipped; the
printed accuracy applies only to images that OpenCV could read.

## Hotkeys (GUI mode)

- `q` — quit
- `s` — save a snapshot to `snapshots/`

## Headless mode

`python run_camera.py --headless` runs without any window. Frames where
salt is detected are auto-saved to `snapshots/` (rate-limited to one
every 5 seconds when not using the inspection MQTT bridge) and printed to
stdout — handy when running the Pi as a background monitor with `systemd`
or `tmux`.

The MJPEG server listens on all network interfaces at port 5800 and has no
authentication. Keep it on a trusted LAN and do not forward/expose this port
to the public internet.

## Robot inspection integration (ThingsBoard EU)

The robot firmware and Pi inspection process use separate ThingsBoard
devices. The ESP32 publishes an inspection request when it reaches each
AUTO waypoint or its MANUAL destination. It remains at that location until
the Pi result is routed back to the ESP32, or the 45-second firmware timeout
expires. A timeout aborts the mission rather than allowing it to continue
without an inspection.

Build and flash the current `RobotInspection.ino` together with its adjacent
`.cpp`/`.h` sources. The `RobotInspection.zip` archive in the firmware folder
is an older package and does not include the inspection handshake. After
flashing the current source, Serial Monitor should print
`FW: inspection-flow-v1` at startup and
`TB: MANUAL target reached; requesting inspection` when a MANUAL target is
reached. If these markers are absent, verify that the current source folder
was compiled and uploaded to the intended ESP32.

Every navigation route whose requested destination is within 3 mm of
`(0,0)` now turns to absolute heading `+X` after arrival. This covers MANUAL
commands, AUTO waypoints at the origin, and return-home routes. The existing
movement skip tolerance can leave some odometry position error; check the
reported final `X`/`Y` before treating the physical position as exact.

When `control_mode` is `AUTO`, a confirmed gas alarm starts the configured
AUTO waypoint mission without waiting for START or `inspection_time`. The
alarm is already debounced by the gas sensor and is disabled during warm-up;
the mission also requires `gas_ready`, no sensor fault, and valid AUTO
waypoints. It runs once per continuous alarm episode, only after the robot is
idle; an ongoing movement is not interrupted. A STOP suppresses this
automatic response until the gas alarm clears. If waypoint configuration is
missing/invalid, the firmware reports the issue once and waits; it starts the
mission automatically if the configuration becomes valid before that alarm
clears.

On the Pi, keep the Pi device's **Device Access Token** in the local
`config/inspection_pi.env` file, not in Python source. Restrict its permissions
and load it before starting the process. The config file can contain
`export TB_DEVICE_ACCESS_TOKEN='<Pi device token>'`. For a one-time manual
start, use:

```bash
# inspection_pi.env contains: export TB_DEVICE_ACCESS_TOKEN='<Pi device token>'
chmod 600 config/inspection_pi.env
set -a
source config/inspection_pi.env
set +a
# Optional when the system CA store does not trust the ThingsBoard endpoint:
export TB_MQTT_CA_FILE='/path/to/trusted-ca-bundle.pem'
python run_camera.py --headless --tb-mqtt
```

#### Start automatically at boot

For regular operation, install the provided systemd service. It runs the
camera as user `pi`, reads the existing token file through
`run_inspection.sh`, and restarts the process if it exits unexpectedly. This
avoids manually sourcing the token file each time and starts the inspection
bridge after the Pi boots.

Run these commands on the Pi from the project directory:

```bash
cd /home/pi/Desktop/New_pro/demo_app
chmod 600 config/inspection_pi.env
sudo cp inspection-camera.service /etc/systemd/system/inspection-camera.service
sudo systemctl daemon-reload
sudo systemctl enable --now inspection-camera.service
```

Check whether the service is running and inspect recent logs:

```bash
sudo systemctl status inspection-camera.service --no-pager
sudo journalctl -u inspection-camera.service -n 50 --no-pager
```

The logs should contain `inspection-flow-v7` and
`[tb-mqtt] connected; subscribed to capture RPC`. To follow logs live, use
`sudo journalctl -u inspection-camera.service -f`; press Ctrl+C to stop viewing
logs (the service keeps running). To stop/start/restart the camera service:

```bash
sudo systemctl stop inspection-camera.service
sudo systemctl start inspection-camera.service
sudo systemctl restart inspection-camera.service
```

When updating the code later, stop the service before copying files, then
start it again and verify the startup marker. A service uses the Python
packages available to `python3`; on the current Pi this is the system Python
environment that successfully imported OpenCV, NumPy, and Paho MQTT. If those
packages are later moved into `.venv`, update `run_inspection.sh` to execute
`"$APP_DIR/.venv/bin/python"` instead of `python3`.

For a USB webcam, add `--no-csi`:

```bash
python run_camera.py --headless --tb-mqtt --no-csi
```

The USB webcam defaults to index `0`. If it is listed as another `/dev/videoN`
device, select that index with `--camera-index N`, for example:

```bash
python run_camera.py --headless --tb-mqtt --no-csi --camera-index 1
```

At startup the program verifies that the webcam returns an actual frame. If
the device opens but cannot provide frames, it exits with an explicit error
instead of connecting MQTT and leaving capture RPCs unanswered.
The startup log includes `run_camera.py inspection-flow-v7`; use this marker
to verify which copy is running instead of relying only on Explorer's
last-modified timestamp.

The MQTT host defaults to `mqtt.eu.thingsboard.cloud:8883`. TLS certificate
verification is enabled; do not disable it. Use the Pi device token here,
not the ESP32 token or a user JWT.
Keep the Pi and ESP32 clocks synchronized with NTP; requests older than
40 seconds or more than 5 seconds ahead of the Pi clock are rejected.

Configure two ThingsBoard Rule Engine routes:

1. When telemetry from the ESP32 contains `inspection_request_id`, send an
   RPC named `capture` to the Pi device. Map its params to:
   `request_id` = `inspection_request_id`, `point` = `inspection_point`,
   `x_mm` = `inspection_x_mm`, and `y_mm` = `inspection_y_mm`.
   Also map `requested_at_ms` = `inspection_requested_at_ms`; set the
   outbound RPC expiry to no more than 40 seconds.
2. When telemetry from the Pi contains `inspection_result_id`, send an RPC
   named `inspection_result` to the ESP32 device with params:
   `request_id` = `inspection_result_id` and `result` =
   `inspection_result` (`SALT` or `CLEAN`).

The Pi saves only positive inspection frames in `snapshots/`. Filenames use
the commanded target coordinates and UTC+7 capture time, for example
`Salt_400_-400_27_10_2026_145912.jpg`. A suffix is added if a file with the
same name already exists. Clean inspection results are still reported to the
robot so it can continue, but clean frames are not saved.

### Display SALT images directly in ThingsBoard

The Pi keeps the full-resolution image in `snapshots/` and sends a second,
compressed JPEG as a `data:image/jpeg;base64,...` telemetry value. This uses
the existing ThingsBoard MQTT connection and requires no Cloudflare account,
public image host, or additional credential. The embedded JPEG is capped at
20 KiB before base64 encoding to keep MQTT telemetry small; the full-size
local copy is unchanged. If a SALT image cannot be compressed within that
limit, the inspection result is still reported and
`inspection_image_status` explains the image delivery state.

When the robot requests an inspection, the Pi waits 5 seconds for the camera
and robot to settle, then classifies five frames 0.5 seconds apart. Three or
more SALT results are required to report SALT; the Pi saves the strongest
SALT frame from that sample window. This avoids basing the result on a single
frame taken immediately after arrival. Sampling adds about 7 seconds plus
inference processing, within the firmware's 45-second inspection timeout.

No R2 configuration or extra package installation is required. After
updating the Pi project files, continue loading the existing
`config/inspection_pi.env` containing `TB_DEVICE_ACCESS_TOKEN` and start the
camera process as described above. The startup log should include
`inspection-flow-v7`. On a SALT result, telemetry contains
`latest_salt_image` and `latest_salt_filename`; a CLEAN result leaves the
latest SALT image unchanged.

To display the image, add an **HTML Value Card** to the ThingsBoard dashboard
using `InspectionPi` as the datasource. Add the telemetry keys
`latest_salt_image` and `latest_salt_filename`, and set each key's **label**
to the same exact text as its key name. Use this HTML template:

```html
<div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;">
  <img src="${latest_salt_image}" alt="Latest salt capture"
       style="max-width:100%;max-height:85%;object-fit:contain;">
  <div style="font-size:12px;overflow-wrap:anywhere;">
    ${latest_salt_filename}
  </div>
</div>
```

Save the widget and dashboard, then perform an inspection that returns SALT.
The image is carried inside telemetry, so ThingsBoard dashboard viewers need
permission to view the `InspectionPi` device telemetry. This avoids
third-party public image hosting, but the encoded image value is stored as
telemetry each time a SALT result is reported. The `Photo camera input` widget
is for taking or submitting a photo from the dashboard client; it does not
display files from the Pi.

The Electron control panel now targets ThingsBoard EU and sends the firmware
keys: `control_mode`, `manual_x`/`manual_y`, `auto_x1`..`auto_x3` and
`auto_y1`..`auto_y3`, `gas_alarm_threshold`, and `inspection_time`. Its Start
and Stop buttons use device RPC. Enter the EU account credentials and the
ESP32 Device ID in the connection panel; credentials are not prefilled.

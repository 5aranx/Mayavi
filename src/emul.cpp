#include "emul.h"

#include <BLE2902.h>
#include <BLEAdvertising.h>
#include <BLEDevice.h>
#include <BLEHIDDevice.h>
#include <BLESecurity.h>
#include <esp_gap_ble_api.h>
#include <atomic>

#include "config.h"
#include "hid.h"

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------
static const ProfileDef kProfiles[] = {
    {"keyboard",    "Wireless Keyboard", 0x03C1, "Wireless Keyboard", "keyboard"},
    {"mouse",       "Wireless Mouse",    0x03C2, "Wireless Mouse",    "mouse"},
    {"gamepad",     "Wireless Gamepad",  0x03C4, "Wireless Gamepad",  "gamepad"},
    {"joystick",    "Joystick",          0x03C3, "Wireless Joystick", "gamepad"},
    {"pen",         "Digital Pen",       0x03C7, "Digital Pen",       "keyboard"},
    {"android-tv",  "Android TV",        0x0280, "Android TV",        "keyboard"},
    {"apple-tv",    "Apple TV",          0x0280, "Apple TV",          "keyboard"},
    {"airtag",      "AirTag",            0x0200, "AirTag",            "tracker"},
    {"jiotag",      "JioTag",            0x0200, "JioTag",            "tracker"},
    {"hrm",         "Heart Rate",        0x0341, "HR Sensor",         "sensor"},
    {"custom",      "Custom",            0x03C0, "Mayavi",           "keyboard"},
};
static const int kProfileCount = sizeof(kProfiles) / sizeof(kProfiles[0]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
static BLEServer *s_server = nullptr;
static BLEHIDDevice *s_hid = nullptr;

static std::atomic<bool> s_adv{false};
static std::atomic<bool> s_conn{false};
static std::atomic<bool> s_secure{false};
static std::atomic<bool> s_shouldAdv{false};
static uint32_t s_advUntil = 0;    // 0 = no auto stop
static std::atomic<uint32_t> s_restartAt{0};
static std::atomic<uint16_t> s_connId{0};

// ---------------------------------------------------------------------------
// Advertising payload
// ---------------------------------------------------------------------------
static void advAdd(BLEAdvertisementData &d, uint8_t type, const uint8_t *v, size_t n) {
  if (n > 29) n = 29;  // one AD element cannot exceed 31 bytes with header
  std::string s;
  s.reserve(n + 2);
  s.push_back((char)(uint8_t)(n + 1));
  s.push_back((char)type);
  s.append((const char *)v, n);
  d.addData(s);
}

static uint16_t appearanceNow() {
  const Settings &c = settings::get();
  const ProfileDef *p = emul::profile(c.profile);
  if (!p) return c.appearance;
  if (strcmp(p->id, "custom") == 0) return c.appearance;
  return p->appearance;
}

// GAP operations are asynchronous. The Arduino 2.x wrappers return void and
// do not wait for raw-data configuration; use checked IDF calls instead.
static std::atomic<int> s_dataResult{-1}, s_scanResult{-1};
static std::atomic<int> s_startResult{-1}, s_stopResult{-1};
static String s_advError;
static bool s_gapTimedOut = false;

static void advertisingGapEvent(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t *param) {
  switch (event) {
    case ESP_GAP_BLE_ADV_DATA_RAW_SET_COMPLETE_EVT:
      s_dataResult = param->adv_data_raw_cmpl.status;
      break;
    case ESP_GAP_BLE_SCAN_RSP_DATA_RAW_SET_COMPLETE_EVT:
      s_scanResult = param->scan_rsp_data_raw_cmpl.status;
      break;
    case ESP_GAP_BLE_ADV_START_COMPLETE_EVT:
      s_adv = param->adv_start_cmpl.status == ESP_BT_STATUS_SUCCESS && !s_conn;
      s_startResult = param->adv_start_cmpl.status;
      break;
    case ESP_GAP_BLE_ADV_STOP_COMPLETE_EVT:
      if (param->adv_stop_cmpl.status == ESP_BT_STATUS_SUCCESS) s_adv = false;
      s_stopResult = param->adv_stop_cmpl.status;
      break;
    default:
      break;
  }
}

static bool waitForGap(esp_err_t result, std::atomic<int> &completion, const char *operation) {
  if (result != ESP_OK) {
    s_advError = String(operation) + " rejected (" + String((int)result) + ")";
  } else {
    const uint32_t started = millis();
    // Yield to the Bluetooth task while waiting. Never wait from a callback.
    while (completion.load() < 0 && millis() - started < 1000) delay(1);
    const int status = completion.load();
    if (status == ESP_BT_STATUS_SUCCESS) return true;
    if (status < 0) {
      // Late completions cannot be mistaken for a subsequent request. A reboot
      // is required after a controller timeout before configuring again.
      s_gapTimedOut = true;
      s_advError = String(operation) + " timed out; reboot the board to retry";
    } else {
      s_advError = String(operation) + " failed (status " + String(status) + ")";
    }
  }
  s_shouldAdv = false;
  Serial.printf("[ble] %s\n", s_advError.c_str());
  return false;
}

static bool stopAdvertising() {
  s_stopResult = -1;
  return waitForGap(esp_ble_gap_stop_advertising(), s_stopResult, "Stop advertising");
}

static void buildAdvertisingData(BLEAdvertisementData &data, BLEAdvertisementData &rsp) {
  const Settings &c = settings::get();
  const uint8_t flags = 0x06;  // General Discoverable, LE only.
  advAdd(data, 0x01, &flags, 1);
  data.setAppearance(appearanceNow());

  // Identify HID in the primary packet, including for passive/service-filtered
  // scans that have not yet fetched a scan response.
  const uint8_t hidService[] = {0x12, 0x18};
  advAdd(data, 0x03, hidService, sizeof(hidService));

  const size_t nameLen = strnlen(c.bleName, MAX_BLE_NAME);
  if (c.mode == ADV_SWIFT_PAIR) {
    // Microsoft LE-only Swift Pair: company 0x0006, beacon 0x03,
    // sub-scenario 0x00, reserved RSSI 0x80, optional display name.
    // 11 bytes of flags/appearance/service + 7 header bytes + 13 name = 31.
    uint8_t mfr[5 + 13] = {0x06, 0x00, 0x03, 0x00, 0x80};
    const size_t n = nameLen > 13 ? 13 : nameLen;
    memcpy(&mfr[5], c.bleName, n);
    advAdd(data, 0xFF, mfr, 5 + n);
  } else {
    // 11 bytes of mandatory fields + 2 name header bytes leaves 18 bytes.
    const size_t n = nameLen > 18 ? 18 : nameLen;
    advAdd(data, n < nameLen ? 0x08 : 0x09, (const uint8_t *)c.bleName, n);
  }
  // The complete name fits in the separate scan response (27 bytes max).
  advAdd(rsp, 0x09, (const uint8_t *)c.bleName, nameLen);
}

static bool applyAdvertising() {
  if (s_gapTimedOut) {
    s_advError = "Bluetooth controller timed out; reboot the board to retry";
    s_shouldAdv = false;
    return false;
  }
  s_advError = "";
  if (s_adv && !stopAdvertising()) return false;
  if (s_conn) {
    s_advError = "A Bluetooth host is already connected; disconnect it first";
    s_shouldAdv = false;
    return false;
  }

  BLEAdvertisementData data, rsp;
  buildAdvertisingData(data, rsp);
  // Persist even on timeout: the controller may still own a pending request.
  // A timeout latches s_gapTimedOut, preventing another request overwriting them.
  static std::string packet, response;
  packet = data.getPayload();
  response = rsp.getPayload();
  s_dataResult = -1;
  if (!waitForGap(esp_ble_gap_config_adv_data_raw((uint8_t *)packet.data(), packet.size()),
                  s_dataResult, "Configure advertising")) return false;
  s_scanResult = -1;
  if (!waitForGap(esp_ble_gap_config_scan_rsp_data_raw((uint8_t *)response.data(), response.size()),
                  s_scanResult, "Configure scan response")) return false;

  esp_ble_adv_params_t params = {};
  params.adv_int_min = 0x30;
  params.adv_int_max = 0x60;
  params.adv_type = ADV_TYPE_IND;  // connectable, undirected
  params.own_addr_type = BLE_ADDR_TYPE_PUBLIC;
  params.peer_addr_type = BLE_ADDR_TYPE_PUBLIC;
  params.channel_map = ADV_CHNL_ALL;
  params.adv_filter_policy = ADV_FILTER_ALLOW_SCAN_ANY_CON_ANY;
  s_startResult = -1;
  // Only the GAP completion event sets s_adv: API acceptance is not success.
  return waitForGap(esp_ble_gap_start_advertising(&params), s_startResult, "Start advertising");
}

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *server) override {
    s_conn = true;
    s_secure = false;
    s_adv = false;
    s_connId = server->getConnId();
    hid::setConnected(true);
    Serial.println("[ble] host connected, negotiating security");
  }

  void onDisconnect(BLEServer *server) override {
    (void)server;
    s_conn = false;
    s_secure = false;
    s_adv = false;
    hid::setConnected(false);
    Serial.println("[ble] host disconnected");
    if (s_shouldAdv) s_restartAt = millis() + 500;
  }
};

class SecurityCallbacks : public BLESecurityCallbacks {
  uint32_t onPassKeyRequest() override { return 123456; }
  void onPassKeyNotify(uint32_t passKey) override { (void)passKey; }
  bool onSecurityRequest() override { return true; }
  bool onConfirmPIN(uint32_t pin) override { (void)pin; return true; }

  void onAuthenticationComplete(esp_ble_auth_cmpl_t cmpl) override {
    s_secure = cmpl.success;
    if (cmpl.success) {
      s_shouldAdv = false;
      Serial.println("[ble] paired and encrypted -- waiting for host HID subscription");
    } else {
      Serial.println("[ble] pairing failed");
    }
  }
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
namespace emul {

void begin() {
  const Settings &c = settings::get();

  BLEDevice::init(c.bleName);
  BLEDevice::setCustomGapHandler(advertisingGapEvent);
  BLEDevice::setEncryptionLevel(ESP_BLE_SEC_ENCRYPT);

  s_server = BLEDevice::createServer();
  s_server->setCallbacks(new ServerCallbacks());

  s_hid = new BLEHIDDevice(s_server);
  // The manufacturer characteristic is created lazily by the getter; calling
  // the setter first dereferences a null pointer (core lib bug, not ours).
  s_hid->manufacturer();
  s_hid->manufacturer("Mayavi");
  s_hid->pnp(0x02, 0x02E5, 0x0001, 0x0100);
  s_hid->hidInfo(0x00, 0x01);
  s_hid->reportMap((uint8_t *)hid::kReportMap, hid::kReportMapLen);

  hid::attach(s_hid);
  s_hid->startServices();

  // Must come after startServices(): setBatteryLevel() notifies, and a
  // characteristic has no service handle until the service is started.
  s_hid->setBatteryLevel(100);

  BLESecurity *sec = new BLESecurity();
  sec->setAuthenticationMode(ESP_LE_AUTH_REQ_SC_BOND);
  sec->setCapability(ESP_IO_CAP_NONE);  // Just Works, no passkey
  sec->setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  sec->setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLEDevice::setSecurityCallbacks(new SecurityCallbacks());

  Serial.printf("[ble] HID device up as \"%s\"\n", c.bleName);
}

void loop() {
  const uint32_t now = millis();

  // Cancel any late start completion after a failed/timed-out request.
  if (s_adv && !s_shouldAdv && !s_conn) {
    stopAdvertising();
    return;
  }

  if (s_restartAt && now >= s_restartAt) {
    s_restartAt = 0;
    if (s_shouldAdv && !s_conn) {
      if (applyAdvertising()) Serial.println("[ble] advertising again");
    }
  }

  if (s_shouldAdv && !s_conn && s_advUntil && now > s_advUntil) {
    Serial.println("[ble] discovery window closed");
    stop();
  }
}

bool start(uint32_t seconds) {
  if (s_conn) {
    s_advError = "A Bluetooth host is already connected; disconnect it first";
    return false;
  }

  if (seconds == 0) seconds = settings::get().discoverySec;
  if (seconds < DISCOVERY_MIN_SEC) seconds = DISCOVERY_MIN_SEC;
  if (seconds > DISCOVERY_MAX_SEC) seconds = DISCOVERY_MAX_SEC;

  s_shouldAdv = true;
  if (!applyAdvertising()) return false;
  s_advUntil = millis() + seconds * 1000;
  Serial.printf("[ble] advertising \"%s\" for %lu s\n", settings::get().bleName,
                (unsigned long)seconds);
  return true;
}

void stop() {
  s_shouldAdv = false;
  s_advUntil = 0;
  s_restartAt = 0;

  if (s_adv) {
    stopAdvertising();
  }
  if (s_conn && s_server) {
    s_server->disconnect(s_connId);
  }
  Serial.println("[ble] stopped");
}

String error() { return s_advError; }
bool advertising() { return s_adv; }
bool connected() { return s_conn; }
bool ready() { return s_conn && s_secure && hid::keyboardReady(); }

int bonds() {
  int n = esp_ble_get_bond_device_num();
  return n < 0 ? 0 : n;
}

uint32_t secondsLeft() {
  if (!s_advUntil || !s_adv) return 0;
  const int32_t left = (int32_t)(s_advUntil - millis());
  return left > 0 ? (uint32_t)(left / 1000) : 0;
}

int profileCount() { return kProfileCount; }

const ProfileDef *profile(int i) {
  if (i < 0 || i >= kProfileCount) return nullptr;
  return &kProfiles[i];
}

int currentProfile() {
  const int i = settings::get().profile;
  return (i >= 0 && i < kProfileCount) ? i : 0;
}

String currentProfileId() {
  const ProfileDef *p = profile(currentProfile());
  return p ? String(p->id) : String("custom");
}

bool setProfile(const String &id) {
  for (int i = 0; i < kProfileCount; i++) {
    if (id.equalsIgnoreCase(kProfiles[i].id)) {
      Settings &c = settings::get();
      c.profile = (uint8_t)i;
      if (strcmp(kProfiles[i].id, "custom") != 0) c.appearance = kProfiles[i].appearance;
      // The profile brings its own identity with it.
      strncpy(c.bleName, kProfiles[i].name, sizeof(c.bleName) - 1);
      c.bleName[sizeof(c.bleName) - 1] = '\0';
      settings::save();
      if (s_adv) applyAdvertising();
      return true;
    }
  }
  return false;
}

void setName(const char *name) {
  Settings &c = settings::get();
  strncpy(c.bleName, name, MAX_BLE_NAME);
  c.bleName[MAX_BLE_NAME] = '\0';
  settings::save();
  if (s_adv) applyAdvertising();
}

void setMode(uint8_t mode) {
  Settings &c = settings::get();
  c.mode = (mode == ADV_BEACON) ? ADV_BEACON : ADV_SWIFT_PAIR;
  settings::save();
  if (s_adv) applyAdvertising();
}

void setAppearance(uint16_t appearance) {
  Settings &c = settings::get();
  c.appearance = appearance;
  // Raw appearance implies the custom profile.
  c.profile = (uint8_t)(kProfileCount - 1);
  settings::save();
  if (s_adv) applyAdvertising();
}

void forgetBonds() {
  int n = esp_ble_get_bond_device_num();
  if (n <= 0) {
    Serial.println("[ble] no stored bonds");
    return;
  }
  if (n > 16) n = 16;

  esp_ble_bond_dev_t list[16];
  if (esp_ble_get_bond_device_list(&n, list) == ESP_OK) {
    for (int i = 0; i < n; i++) {
      esp_ble_remove_bond_device(list[i].bd_addr);
    }
    Serial.printf("[ble] cleared %d bond(s)\n", n);
  }
}

const char *stateText() {
  if (ready()) return "ready";
  if (s_conn) return "connected";
  if (s_adv) return "advertising";
  if (s_advError.length()) return "error";
  return "idle";
}

}  // namespace emul

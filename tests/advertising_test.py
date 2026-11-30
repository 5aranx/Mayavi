"""Native tests of the production BLE packet builder and checked GAP operations.

The fake controller completes requests only when delay() yields, so these tests
catch starting before configuration completes and reporting success too early.
"""
from pathlib import Path
import subprocess
import tempfile
import unittest
from api_json_test import ROOT, function


class AdvertisingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        source = (ROOT / 'src/emul.cpp').read_text()
        stub = r'''
#include <atomic>
#include <string>
#include <vector>
#include <map>
#include <cassert>
#include <cstring>
#include <cstdint>
#include <type_traits>
#include "config.h"
class String : public std::string {
 public:
  using std::string::string;
  String(const std::string &s) : std::string(s) {}
  template<class T, typename std::enable_if<std::is_arithmetic<T>::value, int>::type = 0>
  String(T value) : std::string(std::to_string(value)) {}
};
struct Settings { char bleName[32] = "Wireless Keyboard"; uint8_t mode = 1; };
namespace settings { Settings cfg; Settings &get() { return cfg; } }
constexpr uint8_t ADV_SWIFT_PAIR = 0;
class BLEAdvertisementData {
  std::string payload;
 public:
  void addData(const std::string &s) { if (payload.size() + s.size() <= 31) payload += s; }
  void setAppearance(uint16_t a) {
    const char bytes[] = {3, 0x19, (char)(a & 255), (char)(a >> 8)};
    addData(std::string(bytes, 4));
  }
  std::string getPayload() const { return payload; }
};
uint16_t appearanceNow() { return 0x03c1; }
using esp_err_t = int;
constexpr int ESP_OK = 0, ESP_BT_STATUS_SUCCESS = 0;
constexpr int ADV_TYPE_IND = 0, BLE_ADDR_TYPE_PUBLIC = 0;
constexpr int ADV_CHNL_ALL = 7, ADV_FILTER_ALLOW_SCAN_ANY_CON_ANY = 0;
enum esp_gap_ble_cb_event_t {
 ESP_GAP_BLE_ADV_DATA_RAW_SET_COMPLETE_EVT,
 ESP_GAP_BLE_SCAN_RSP_DATA_RAW_SET_COMPLETE_EVT,
 ESP_GAP_BLE_ADV_START_COMPLETE_EVT,
 ESP_GAP_BLE_ADV_STOP_COMPLETE_EVT,
};
struct Completion { int status = 0; };
struct esp_ble_gap_cb_param_t {
 Completion adv_data_raw_cmpl, scan_rsp_data_raw_cmpl, adv_start_cmpl, adv_stop_cmpl;
};
struct esp_ble_adv_params_t {
 int adv_int_min, adv_int_max, adv_type, own_addr_type, peer_addr_type, channel_map, adv_filter_policy;
};
struct { void printf(const char *, ...) {} } Serial;
std::atomic<bool> s_adv{false}, s_conn{false}, s_shouldAdv{true};
uint32_t tick = 0;
uint32_t millis() { return tick; }
void delay(uint32_t ms);
esp_err_t esp_ble_gap_stop_advertising();
esp_err_t esp_ble_gap_config_adv_data_raw(uint8_t *, uint32_t);
esp_err_t esp_ble_gap_config_scan_rsp_data_raw(uint8_t *, uint32_t);
esp_err_t esp_ble_gap_start_advertising(esp_ble_adv_params_t *);
'''
        stub += function(source, 'static void advAdd(') + '\n'
        begin = source.index('// GAP operations are asynchronous.')
        end = source.index('// ---------------------------------------------------------------------------\n// Callbacks', begin)
        stub += source[begin:end]
        stub += r'''
std::vector<int> operations;
int failOperation = -1, failure = 0; // 1 immediate, 2 callback, 3 missing callback
int scheduled = -1;
bool dataDone = false, scanDone = false;
int submit(int operation) {
 assert(scheduled < 0); // a previous asynchronous operation is still outstanding
 operations.push_back(operation);
 if (operation == failOperation && failure == 1) return 42;
 if (operation != failOperation || failure != 3) scheduled = operation;
 return ESP_OK;
}
void delay(uint32_t ms) {
 tick += ms;
 if (scheduled < 0) return;
 const int event = scheduled;
 scheduled = -1;
 const int result = event == failOperation && failure == 2 ? 4 : 0;
 esp_ble_gap_cb_param_t param;
 param.adv_data_raw_cmpl.status = result;
 param.scan_rsp_data_raw_cmpl.status = result;
 param.adv_start_cmpl.status = result;
 param.adv_stop_cmpl.status = result;
 if (event == 0 && result == 0) dataDone = true;
 if (event == 1 && result == 0) scanDone = true;
 advertisingGapEvent((esp_gap_ble_cb_event_t)event, &param);
}
esp_err_t esp_ble_gap_stop_advertising() { return submit(3); }
esp_err_t esp_ble_gap_config_adv_data_raw(uint8_t *, uint32_t size) {
 assert(size <= 31); return submit(0);
}
esp_err_t esp_ble_gap_config_scan_rsp_data_raw(uint8_t *, uint32_t size) {
 assert(dataDone && size <= 31); return submit(1);
}
esp_err_t esp_ble_gap_start_advertising(esp_ble_adv_params_t *params) {
 assert(dataDone && scanDone && !s_adv);
 assert(params->adv_type == ADV_TYPE_IND);
 assert(params->own_addr_type == BLE_ADDR_TYPE_PUBLIC);
 assert(params->channel_map == ADV_CHNL_ALL);
 assert(params->adv_filter_policy == ADV_FILTER_ALLOW_SCAN_ANY_CON_ANY);
 return submit(2);
}
std::map<uint8_t, std::string> fields(const std::string &packet) {
 assert(packet.size() <= 31);
 std::map<uint8_t, std::string> result;
 for (size_t offset = 0; offset < packet.size();) {
   const uint8_t len = packet[offset];
   assert(len >= 1 && offset + len + 1 <= packet.size());
   const uint8_t type = packet[offset + 1];
   assert(!result.count(type));
   result[type] = packet.substr(offset + 2, len - 1);
   offset += len + 1;
 }
 return result;
}
void reset() {
 s_adv = false; s_conn = false; s_shouldAdv = true;
 s_gapTimedOut = false; s_advError = ""; tick = 0;
 scheduled = -1; operations.clear(); dataDone = scanDone = false;
 s_dataResult = s_scanResult = s_startResult = s_stopResult = -1;
}
int main(int argc, char **argv) {
 assert(argc == 2);
 const std::string scenario = argv[1];
 if (scenario == "packets") {
   for (int mode = 0; mode < 2; ++mode) {
     settings::cfg.mode = mode;
     for (size_t len : {1u, 13u, 18u, 19u, 25u, 31u}) {
       std::string name(len, 'A');
       std::strcpy(settings::cfg.bleName, name.c_str());
       BLEAdvertisementData data, rsp;
       buildAdvertisingData(data, rsp);
       auto adv = fields(data.getPayload()), scan = fields(rsp.getPayload());
       assert(adv.at(0x01) == std::string(1, '\x06'));
       assert(adv.at(0x03) == std::string("\x12\x18", 2));
       assert(adv.at(0x19) == std::string("\xc1\x03", 2));
       assert(scan.at(0x09) == name.substr(0, 25));
       if (mode == 0) {
         assert(adv.at(0xff).substr(0, 5) == std::string("\x06\x00\x03\x00\x80", 5));
         assert(adv.at(0xff).substr(5) == name.substr(0, 13));
       } else {
         const uint8_t type = len > 18 ? 0x08 : 0x09;
         assert(adv.at(type) == name.substr(0, 18));
       }
     }
   }
 } else if (scenario == "success") {
   assert(applyAdvertising()); assert(s_adv && s_advError.empty());
   assert((operations == std::vector<int>{0, 1, 2}));
 } else if (scenario == "restart") {
   s_adv = true;
   assert(applyAdvertising()); assert(s_adv);
   assert((operations == std::vector<int>{3, 0, 1, 2}));
   assert(stopAdvertising()); assert(!s_adv);
 } else if (scenario == "failures") {
   for (int operation = 0; operation < 3; ++operation) {
     for (int kind : {1, 2}) {
       reset(); failOperation = operation; failure = kind;
       assert(!applyAdvertising()); assert(!s_adv && !s_shouldAdv);
       assert(!s_advError.empty()); assert(!s_gapTimedOut);
       assert(operations.back() == operation);
       assert(operations.size() == (size_t)operation + 1);
     }
   }
 } else if (scenario == "timeout") {
   failOperation = 0; failure = 3;
   assert(!applyAdvertising()); assert(!s_adv && s_gapTimedOut);
   assert(tick == 1000); assert(s_advError.find("timed out") != std::string::npos);
   const auto count = operations.size();
   assert(!applyAdvertising()); assert(operations.size() == count);
 } else if (scenario == "connected") {
   s_conn = true;
   assert(!applyAdvertising()); assert(operations.empty()); assert(!s_adv);
 } else if (scenario == "stop_failure") {
   s_adv = true; failOperation = 3; failure = 2;
   assert(!stopAdvertising()); assert(s_adv); // radio-off was not confirmed
 } else {
   assert(false);
 }
}
'''
        cls.temp = tempfile.TemporaryDirectory(prefix='mayavi-advertising-test-')
        cls.addClassCleanup(cls.temp.cleanup)
        cpp = Path(cls.temp.name) / 'advertising.cpp'
        cls.exe = Path(cls.temp.name) / 'advertising-test'
        cpp.write_text(stub)
        subprocess.run(['g++', '-std=c++17', '-Wall', '-Wextra', '-I', str(ROOT / 'src'), str(cpp), '-o', str(cls.exe)], check=True)

    def run_scenario(self, name):
        subprocess.run([str(self.exe), name], check=True)

    def test_packet_budget_hid_uuid_names_and_swift_pair(self): self.run_scenario('packets')
    def test_start_waits_for_configuration_and_controller_confirmation(self): self.run_scenario('success')
    def test_restart_waits_for_stop_before_reconfiguring(self): self.run_scenario('restart')
    def test_immediate_and_async_failures_never_report_discoverable(self): self.run_scenario('failures')
    def test_timeout_is_bounded_and_cannot_reuse_stale_callbacks(self): self.run_scenario('timeout')
    def test_connected_host_blocks_discovery(self): self.run_scenario('connected')
    def test_stop_failure_does_not_claim_radio_is_off(self): self.run_scenario('stop_failure')


if __name__ == '__main__':
    unittest.main()

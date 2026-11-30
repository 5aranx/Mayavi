"""Compile the real API serializers against small host stubs, then parse their output.

Requires Python 3 and g++; no ESP32 or third-party Python modules needed.
The handler bodies come directly from the firmware, so stray JSON delimiters
are exercised rather than duplicated in a test implementation.
"""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def function(source, signature):
    start = source.index(signature)
    line_end = source.index('\n', start)
    if source[start:line_end].rstrip().endswith('}'):
        return source[start:line_end]
    return source[start:source.index('\n}', start) + 2]


class FirmwareApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        web = (ROOT / 'src/web.cpp').read_text()
        payload = (ROOT / 'src/payload.cpp').read_text()
        emul = (ROOT / 'src/emul.cpp').read_text()
        stub = r'''
#include <string>
#include <iostream>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <type_traits>
#include "config.h"
class String : public std::string {
 public:
  using std::string::string;
  String(const std::string &s) : std::string(s) {}
  template<class T, typename std::enable_if<std::is_arithmetic<T>::value, int>::type = 0>
  String(T value) : std::string(std::to_string(value)) {}
};
struct Settings {
 char apSsid[33] = "Mayavi-Test";
 char apPass[64] = "";
 char bleName[26] = "Mayavi \"Linux\"\n";
 uint16_t appearance = 0x03c1;
 uint8_t mode = 0;
 uint16_t discoverySec = 30;
};
constexpr uint8_t ADV_SWIFT_PAIR = 0;
namespace settings { Settings config; Settings &get() { return config; } }
struct { const char *getChipModel() { return "ESP32-S3"; }
 uint32_t getFreeHeap() { return 123456; } } ESP;
struct Address { String toString() { return "192.168.4.1"; } };
struct { Address softAPIP() { return {}; } } WiFi;
uint32_t millis() { return 42000; }
struct { void send(int code, const char *mime, const String &body) {
 if (code != 200 || std::string(mime) != "application/json") std::abort();
 std::cout << body << '\n';
} } server;
bool s_conn = false, s_secure = false, s_adv = false;
String s_advError;
namespace hid { bool subscribed = false; bool keyboardReady() { return subscribed; } }
namespace emul {
 String error() { return s_advError; }
 bool connected() { return s_conn; }
 bool advertising() { return s_adv; }
 int bonds() { return 1; }
 String currentProfileId() { return "keyboard"; }
 uint32_t secondsLeft() { return 0; }
'''
        stub += function(emul, 'bool ready()') + '\n'
        stub += function(emul, 'const char *stateText()') + '\n}\n'
        stub += r'''
namespace payload {
 String stored = "STRING Hello \"Linux\"\\test\nENTER\n";
 const String &text() { return stored; }
 const char *state() { return "idle"; }
 int progress() { return 0; }
 int countdownLeft() { return 0; }
 int steps() { return 0; }
 int currentStep() { return 0; }
 String error() { return ""; }
'''
        for name in ('presetHello', 'presetText', 'presetLinux'):
            stub += function(payload, 'String ' + name + '()') + '\n'
        stub += '}\n'
        for signature in ('static String jsonEscape(', 'static void handleStatus()',
                          'static void handleSettingsGet()', 'static void handlePayloadGet()'):
            stub += function(web, signature) + '\n'
        stub += r'''
int main() {
 handleStatus(); handleSettingsGet(); handlePayloadGet();
 std::strcpy(settings::config.apPass, "valid-password");
 settings::config.mode = 1;
 handleStatus(); handleSettingsGet();
 for (int bits = 0; bits < 8; ++bits) {
   s_conn = bits & 1; s_secure = bits & 2; hid::subscribed = bits & 4;
   handleStatus();
 }
 s_conn = s_secure = s_adv = false;
 s_advError = "Start advertising failed (\"controller\")";
 handleStatus();
}
'''
        with tempfile.TemporaryDirectory(prefix='mayavi-api-test-') as temp:
            cpp = Path(temp) / 'api.cpp'
            exe = Path(temp) / 'api-test'
            cpp.write_text(stub)
            subprocess.run(['g++', '-std=c++17', '-Wall', '-Wextra', '-I', str(ROOT / 'src'), str(cpp), '-o', str(exe)], check=True)
            output = subprocess.check_output([str(exe)], text=True)
        cls.responses = [json.loads(line) for line in output.splitlines()]

    def test_open_and_secured_network_json(self):
        for status, settings, expected in [(0, 1, True), (3, 4, False)]:
            self.assertIs(self.responses[status]['open'], expected)
            self.assertIs(self.responses[settings]['open'], expected)
            self.assertEqual(self.responses[status]['uptime'], 42)
            self.assertEqual(self.responses[settings]['name'], 'Mayavi "Linux"\n')
        self.assertEqual(self.responses[4]['mode'], 'beacon')

    def test_actual_presets_and_script_escaping(self):
        data = self.responses[2]
        self.assertEqual(data['text'], 'STRING Hello "Linux"\\test\nENTER\n')
        self.assertIn('STRING Hello from Mayavi', data['presets']['text'])
        self.assertNotIn('GUI r', data['presets']['text'])
        self.assertIn('CTRL ALT t\n', data['presets']['linux'])
        self.assertIn("STRING printf 'Hello from Mayavi\\n'\n", data['presets']['linux'])
        self.assertIn('STRING notepad', data['presets']['hello'])

    def test_ready_requires_connection_encryption_and_subscription(self):
        for bits, status in enumerate(self.responses[5:13]):
            self.assertEqual(status['ble']['ready'], bits == 7)
            self.assertEqual(status['ble']['state'] == 'ready', bits == 7)

    def test_discovery_failure_reaches_status_without_claiming_visibility(self):
        ble = self.responses[13]['ble']
        self.assertFalse(ble['advertising'])
        self.assertEqual(ble['state'], 'error')
        self.assertEqual(ble['error'], 'Start advertising failed ("controller")')


if __name__ == '__main__':
    unittest.main()

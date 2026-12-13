/**
 * ==============================================================================
 * WEAVESYNC SCADA - WT32-ETH01 v1.4 INDUSTRIAL PILOT FIRMWARE
 * Client: Ali Haider Industries (SITE Area, Karachi)
 * Targets: Picanol OmniPlus 800, OmniPlus-i, OmniPlus Summum (Model-Agnostic)
 * Hardware: ESP32-ETH01 V1.4 (LAN8720A) + 6-Ch Isolated PC817 Carrier Board
 *           (1.5 kOhm input, 33V Zener clamp, 22 kOhm external pull-ups, B0524S-2WR3)
 * ==============================================================================
 *
 * EXACT v1.4 GPIO PIN MAP (Zero Boot Strapping Traps - Never touch 0, 2, 12, 15):
 *   IN1 PI_STRT -> GPIO 36 (Run / Stop status, input-only)
 *   IN2 PI_PP   -> GPIO 4  (Pick pulse - ESP32 Hardware PCNT Unit 0 + filter)
 *   IN3 PI_WD   -> GPIO 32 (Warp stop drop-wire)
 *   IN4 PI_FD   -> GPIO 33 (Filling / Weft stop optical FD1/FD2)
 *   IN5 PI_LD   -> GPIO 35 (Leno / Selvedge stop, input-only)
 *   IN6 PI_RES  -> GPIO 39 (Reserve / Fault reset, input-only)
 */

#include <Arduino.h>

#ifndef ETH_PHY_ADDR
#define ETH_PHY_ADDR 1
#endif
#ifndef ETH_PHY_POWER
#define ETH_PHY_POWER 16
#endif
#ifndef ETH_PHY_MDC
#define ETH_PHY_MDC 23
#endif
#ifndef ETH_PHY_MDIO
#define ETH_PHY_MDIO 18
#endif
#ifndef ETH_PHY_TYPE
#define ETH_PHY_TYPE ETH_PHY_LAN8720
#endif
#ifndef ETH_CLK_MODE
#define ETH_CLK_MODE ETH_CLOCK_GPIO0_IN
#endif

#include <ETH.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Update.h>
#include <ArduinoJson.h>
#include <driver/pcnt.h>
#include <esp_idf_version.h>
#include <esp_task_wdt.h>
#include <mbedtls/sha256.h>
#include <time.h>

// ------------------------------------------------------------------------------
// Signal Polarity & Authentication Configuration
// ------------------------------------------------------------------------------
// On v1.4 carrier board with 22 kOhm pull-ups on PC817 collectors:
// Active 24V P9 signal drives opto transistor ON -> pulls ESP32 GPIO LOW.
static const bool OPTO_ACTIVE_LOW = true;

#ifndef INGEST_KEY
#define INGEST_KEY ""
#endif
#define INGEST_API_KEY INGEST_KEY
#define GATEWAY_ID "AHI-GW-01"
#define FIRMWARE_VERSION "v2.4.0-v1.4board"

// Target Endpoints (Laptop / Ubuntu Edge Gateway on 192.168.10.1)
static const char* INGEST_SERVER_URL = "http://192.168.10.1:3000/api/ingest/v1/batch";
static const char* GATEWAY_FALLBACK_URL = "http://192.168.10.1:4841/api/ingest/v1/batch";
static const char* OTA_MANIFEST_URL = "http://192.168.10.1:4841/firmware/manifest.json";

// Static Fallback Network (when DHCP times out)
static IPAddress static_ip(192, 168, 10, 2);
static IPAddress gateway_ip(192, 168, 10, 1);
static IPAddress subnet_mask(255, 255, 255, 0);
static IPAddress dns_ip(192, 168, 10, 1);

// ------------------------------------------------------------------------------
// Exact v1.4 Hardware GPIO Definitions
// ------------------------------------------------------------------------------
#define PIN_PI_STRT 36  // IN1: Run / Stop status (input-only)
#define PIN_PI_PP    4  // IN2: Pick Pulse Beat-Up (Hardware PCNT Unit 0)
#define PIN_PI_WD   32  // IN3: Warp Stop (CFG pin)
#define PIN_PI_FD   33  // IN4: Filling Stop (485_EN pin)
#define PIN_PI_LD   35  // IN5: Leno / Selvedge Stop (input-only)
#define PIN_PI_RES  39  // IN6: Spare / Reset (input-only)

#define PCNT_UNIT_BEATUP PCNT_UNIT_0
#define WDT_TIMEOUT_SEC 10
#define RING_CAPACITY 120
#define FRAME_MAX_BYTES 1024
#define HEARTBEAT_INTERVAL_MS 5000UL
#define PCNT_SAMPLE_INTERVAL_MS 1000UL
#define OTA_CHECK_INTERVAL_MS (6UL * 3600UL * 1000UL)

// ------------------------------------------------------------------------------
// 120-Frame Offline RAM Ring Buffer (~10 min Edge Gateway outage tolerance)
// ------------------------------------------------------------------------------
struct BufferedFrame {
  char payload[FRAME_MAX_BYTES];
  uint16_t len;
};

static BufferedFrame s_ring[RING_CAPACITY];
static uint16_t s_ringHead = 0;
static uint16_t s_ringTail = 0;
static uint16_t s_ringCount = 0;

static void ringPush(const char* json, size_t len) {
  if (len == 0 || len >= FRAME_MAX_BYTES) return;
  if (s_ringCount == RING_CAPACITY) {
    // Drop oldest frame to keep latest telemetry flowing
    s_ringHead = (s_ringHead + 1) % RING_CAPACITY;
    s_ringCount--;
  }
  memcpy(s_ring[s_ringTail].payload, json, len);
  s_ring[s_ringTail].payload[len] = '\0';
  s_ring[s_ringTail].len = (uint16_t)len;
  s_ringTail = (s_ringTail + 1) % RING_CAPACITY;
  s_ringCount++;
}

static bool ringPeek(const BufferedFrame** out) {
  if (s_ringCount == 0) return false;
  *out = &s_ring[s_ringHead];
  return true;
}

static void ringPop() {
  if (s_ringCount == 0) return;
  s_ringHead = (s_ringHead + 1) % RING_CAPACITY;
  s_ringCount--;
}

// ------------------------------------------------------------------------------
// Raw Transition Evidence Ring (Last 10 Edge Events)
// ------------------------------------------------------------------------------
struct PinTransition {
  char pin[8];
  int level;
  long offsetMsFromStop;
};

static const int HISTORY_SIZE = 10;
static PinTransition pinHistory[HISTORY_SIZE];
static int historyIndex = 0;
static int historyCount = 0;

static void recordPinTransition(const char* pinName, int activeLevel, unsigned long nowMs, unsigned long stopRefMs) {
  int idx = historyIndex % HISTORY_SIZE;
  strncpy(pinHistory[idx].pin, pinName, sizeof(pinHistory[idx].pin) - 1);
  pinHistory[idx].pin[sizeof(pinHistory[idx].pin) - 1] = '\0';
  pinHistory[idx].level = activeLevel;
  pinHistory[idx].offsetMsFromStop = (stopRefMs > 0) ? (long)(nowMs - stopRefMs) : 0L;
  historyIndex++;
  if (historyCount < HISTORY_SIZE) historyCount++;
}

// ------------------------------------------------------------------------------
// Identity, Telemetry State & Rolling RPM Estimator (Zero-Mock: starts at 0)
// ------------------------------------------------------------------------------
static Preferences prefs;
static uint32_t bootId = 1;
static unsigned long monotonicSeq = 1;
static unsigned long totalPicks = 0;
static unsigned long intervalPicks = 0;
static unsigned long picksSinceLastStart = 0;

static uint16_t rpmWindow[5] = {0, 0, 0, 0, 0};
static uint8_t rpmWindowIdx = 0;
static uint8_t rpmWindowFilled = 0;
static unsigned long measuredRpm = 0;

static bool eth_connected = false;
static String deviceMacRaw = "";
static String deviceMacClean = "";
static String autoMachineId = "";

static bool currentRunningState = false;
static bool prevRawStrt = false;
static bool prevRawWd = false;
static bool prevRawFd = false;
static bool prevRawLd = false;
static bool prevRawRes = false;

static String currentStopCategory = "";
static unsigned long stateChangeTimeMs = 0;
static String stateChangeIso = "";
static unsigned long stopDetectTimeMs = 0;
static unsigned long lastHeartbeatMs = 0;
static unsigned long lastPcntSampleMs = 0;
static unsigned long lastOtaCheckMs = 0;
static bool bootOtaChecked = false;
static int lastHttpStatus = 0;

// Stop classification window flags [-300ms, +1000ms]
static unsigned long lastFdActiveMs = 0;
static unsigned long lastWdActiveMs = 0;
static unsigned long lastLdActiveMs = 0;
static bool pendingStopClassify = false;
static unsigned long stopEdgeDetectedMs = 0;

static bool hexEqualIgnoreCase(const char* a, const char* b) {
  if (!a || !b) return false;
  while (*a && *b) {
    if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
    a++;
    b++;
  }
  return *a == '\0' && *b == '\0';
}

static bool isSignalActive(int rawPinLevel) {
  return OPTO_ACTIVE_LOW ? (rawPinLevel == LOW) : (rawPinLevel == HIGH);
}

static String buildIsoTimestamp() {
  time_t nowSec = 0;
  time(&nowSec);
  if (nowSec > 1700000000L) {
    struct tm tmUtc;
    gmtime_r(&nowSec, &tmUtc);
    char buf[32];
    strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &tmUtc);
    return String(buf);
  }
  return String(millis());
}

static void refreshIdentityFromMac() {
  String mac = ETH.macAddress();
  if (mac.isEmpty() || mac == "00:00:00:00:00:00") return;
  deviceMacRaw = mac;
  String clean = "";
  for (size_t i = 0; i < mac.length(); i++) {
    char c = mac[i];
    if (isxdigit((unsigned char)c)) clean += (char)toupper((unsigned char)c);
  }
  deviceMacClean = clean;
  String last4 = clean.length() >= 4 ? clean.substring(clean.length() - 4) : clean;
  autoMachineId = "Loom-Auto-" + last4;
}

// ------------------------------------------------------------------------------
// ESP32 Hardware Watchdog (10s Timeout)
// ------------------------------------------------------------------------------
static void initWatchdog() {
#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0)
  esp_task_wdt_config_t wdtCfg = {
      .timeout_ms = WDT_TIMEOUT_SEC * 1000,
      .idle_core_mask = 0,
      .trigger_panic = true,
  };
  esp_task_wdt_reconfigure(&wdtCfg);
  esp_task_wdt_add(NULL);
#else
  esp_task_wdt_init(WDT_TIMEOUT_SEC, true);
  esp_task_wdt_add(NULL);
#endif
}

// ------------------------------------------------------------------------------
// ESP32 Hardware Pulse Counter (PCNT) on GPIO 4 (1:1 Strict Count)
// ------------------------------------------------------------------------------
static void initHardwarePcnt() {
  pcnt_config_t pcntConfig;
  memset(&pcntConfig, 0, sizeof(pcnt_config_t));
  pcntConfig.pulse_gpio_num = PIN_PI_PP;
  pcntConfig.ctrl_gpio_num = PCNT_PIN_NOT_USED;
  pcntConfig.channel = PCNT_CHANNEL_0;
  pcntConfig.unit = PCNT_UNIT_BEATUP;
  pcntConfig.pos_mode = OPTO_ACTIVE_LOW ? PCNT_COUNT_DIS : PCNT_COUNT_INC;
  pcntConfig.neg_mode = OPTO_ACTIVE_LOW ? PCNT_COUNT_INC : PCNT_COUNT_DIS;
  pcntConfig.lctrl_mode = PCNT_MODE_KEEP;
  pcntConfig.hctrl_mode = PCNT_MODE_KEEP;
  pcntConfig.counter_h_lim = 32767;
  pcntConfig.counter_l_lim = 0;

  pcnt_unit_config(&pcntConfig);
  // 800 APB clock cycles (~10 us at 80 MHz) rejects EMI spikes while counting <= 15 Hz beat-up 1:1
  pcnt_set_filter_value(PCNT_UNIT_BEATUP, 800);
  pcnt_filter_enable(PCNT_UNIT_BEATUP);

  pcnt_counter_pause(PCNT_UNIT_BEATUP);
  pcnt_counter_clear(PCNT_UNIT_BEATUP);
  pcnt_counter_resume(PCNT_UNIT_BEATUP);
}

// ------------------------------------------------------------------------------
// Ethernet PHY Events
// ------------------------------------------------------------------------------
static void onEthEvent(WiFiEvent_t event) {
  switch (event) {
    case ARDUINO_EVENT_ETH_START:
      ETH.setHostname("weavesync-ldl-v14");
      break;
    case ARDUINO_EVENT_ETH_CONNECTED:
      refreshIdentityFromMac();
      if (ETH.localIP() != IPAddress(0, 0, 0, 0)) {
        eth_connected = true;
      }
      break;
    case ARDUINO_EVENT_ETH_GOT_IP:
      refreshIdentityFromMac();
      eth_connected = true;
      configTime(0, 0, "192.168.10.1", "pool.ntp.org");
      break;
    case ARDUINO_EVENT_ETH_DISCONNECTED:
    case ARDUINO_EVENT_ETH_STOP:
      eth_connected = false;
      break;
    default:
      break;
  }
}

// ------------------------------------------------------------------------------
// HTTP POST with Primary + Gateway Fallback
// ------------------------------------------------------------------------------
static int postRawPayload(const char* payload, size_t len) {
  if (!ETH.linkUp() && !eth_connected) {
    return -1;
  }

  auto tryUrl = [&](const char* targetUrl) -> int {
    HTTPClient http;
    if (!http.begin(targetUrl)) return -1;
    http.addHeader("Content-Type", "application/json");
    http.addHeader("x-weavesync-key", INGEST_API_KEY);
    http.setTimeout(1500);
    int code = http.POST((uint8_t*)payload, len);
    http.end();
    return code;
  };

  int code = tryUrl(INGEST_SERVER_URL);
  if (code <= 0) {
    code = tryUrl(GATEWAY_FALLBACK_URL);
  }
  return code;
}

static void flushRingBuffer() {
  if (s_ringCount == 0 || (!ETH.linkUp() && !eth_connected)) return;

  // Send up to 10 buffered frames per loop cycle so WDT stays well within 10s
  for (int sent = 0; sent < 10 && s_ringCount > 0; sent++) {
    esp_task_wdt_reset();
    const BufferedFrame* frame = nullptr;
    if (!ringPeek(&frame) || !frame) break;
    int code = postRawPayload(frame->payload, frame->len);
    lastHttpStatus = code;
    if (code >= 200 && code < 300) {
      ringPop();
    } else if (code == 400) {
      // Malformed frame would block queue permanently; drop after logging
      Serial.println("[HTTP 400] Dropping permanently invalid frame from ring.");
      ringPop();
    } else {
      // Transient / network / auth error: keep buffered in order and retry later
      break;
    }
  }
}

// ------------------------------------------------------------------------------
// Enqueue Hardware Telemetry Frame (Strict Zero-Mock)
// ------------------------------------------------------------------------------
static void queueTelemetryFrame(bool running, const String& stopCat,
                                bool pStrt, bool pPp, bool pWd, bool pFd, bool pLd, bool pRes) {
  refreshIdentityFromMac();
  String mac = deviceMacRaw.isEmpty() ? ETH.macAddress() : deviceMacRaw;
  String macTag = deviceMacClean.isEmpty() ? String("WT32NODE") : deviceMacClean;
  String mId = autoMachineId.isEmpty() ? String("Loom-Auto-0000") : autoMachineId;

  unsigned long seqNum = monotonicSeq++;
  String msgId = macTag + "-" + String(bootId) + "-" + String(seqNum);

  JsonDocument doc;
  doc["deviceId"] = mac;
  doc["machineId"] = mId;
  doc["gatewayId"] = GATEWAY_ID;
  doc["ip"] = ETH.localIP().toString();
  doc["fw"] = FIRMWARE_VERSION;
  doc["bootId"] = bootId;
  doc["seq"] = seqNum;
  doc["msgId"] = msgId;
  doc["ts"] = buildIsoTimestamp();
  doc["uptimeMs"] = millis();
  doc["rpm"] = running ? measuredRpm : 0;
  doc["picksDelta"] = intervalPicks;
  doc["picksTotal"] = totalPicks;
  if (stateChangeIso.length() >= 20) {
    doc["since"] = stateChangeIso;
  } else {
    doc["stateAgeMs"] = millis() - stateChangeTimeMs;
  }
  if (!running && !stopCat.isEmpty()) {
    doc["stopCategory"] = stopCat;
  }

  JsonObject pins = doc["pins"].to<JsonObject>();
  pins["piStrt"] = pStrt ? 1 : 0;
  pins["piPp"] = pPp ? 1 : 0;
  pins["piWd"] = pWd ? 1 : 0;
  pins["piFd"] = pFd ? 1 : 0;
  pins["piLd"] = pLd ? 1 : 0;
  pins["piRes"] = pRes ? 1 : 0;

  if (historyCount > 0) {
    JsonArray histArray = doc["rawPinHistory"].to<JsonArray>();
    for (int i = 0; i < historyCount; i++) {
      JsonObject hItem = histArray.add<JsonObject>();
      hItem["pin"] = pinHistory[i].pin;
      hItem["level"] = pinHistory[i].level;
      hItem["offsetMsFromStop"] = pinHistory[i].offsetMsFromStop;
    }
  }

  static char outBuf[FRAME_MAX_BYTES];
  size_t written = serializeJson(doc, outBuf, sizeof(outBuf));
  if (written > 0 && written < sizeof(outBuf)) {
    // Only reset intervalPicks once safely serialized into ring buffer
    intervalPicks = 0;
    ringPush(outBuf, written);
  }
}

// ------------------------------------------------------------------------------
// Pull-Based Local HTTP OTA with SHA-256 Checksum Verification
// ------------------------------------------------------------------------------
static void checkForOtaUpdate() {
  if (!ETH.linkUp() && !eth_connected) return;

  HTTPClient http;
  if (!http.begin(OTA_MANIFEST_URL)) return;
  if (strlen(INGEST_API_KEY) > 0) {
    http.addHeader("x-weavesync-key", INGEST_API_KEY);
  }
  http.setTimeout(3000);
  int code = http.GET();
  if (code != 200) {
    http.end();
    return;
  }

  String manifestBody = http.getString();
  http.end();

  JsonDocument mDoc;
  if (deserializeJson(mDoc, manifestBody) != DeserializationError::Ok) {
    return;
  }

  const char* remoteVersion = mDoc["version"];
  const char* remoteUrl = mDoc["url"];
  const char* expectedSha = mDoc["sha256"];
  if (!remoteVersion || !remoteUrl || !expectedSha) return;
  if (strcmp(remoteVersion, FIRMWARE_VERSION) == 0) return;
  if (strlen(expectedSha) != 64) return;

  Serial.printf("[OTA] New version available: %s -> %s\n", FIRMWARE_VERSION, remoteVersion);

  HTTPClient binHttp;
  if (!binHttp.begin(remoteUrl)) return;
  if (strlen(INGEST_API_KEY) > 0) {
    binHttp.addHeader("x-weavesync-key", INGEST_API_KEY);
  }
  binHttp.setTimeout(15000);
  int binCode = binHttp.GET();
  if (binCode != 200) {
    binHttp.end();
    return;
  }

  int contentLen = binHttp.getSize();
  if (contentLen <= 0 || !Update.begin((size_t)contentLen)) {
    binHttp.end();
    return;
  }

  WiFiClient* stream = binHttp.getStreamPtr();
  mbedtls_sha256_context shaCtx;
  mbedtls_sha256_init(&shaCtx);
  mbedtls_sha256_starts(&shaCtx, 0);

  uint8_t buf[1024];
  int remaining = contentLen;
  bool abortUpdate = false;

  while (remaining > 0 && binHttp.connected()) {
    esp_task_wdt_reset();
    size_t avail = stream->available();
    if (avail == 0) {
      delay(5);
      continue;
    }
    int toRead = (int)(avail > sizeof(buf) ? sizeof(buf) : avail);
    int n = stream->readBytes(buf, toRead);
    if (n <= 0) {
      abortUpdate = true;
      break;
    }
    mbedtls_sha256_update(&shaCtx, buf, (size_t)n);
    if (Update.write(buf, (size_t)n) != (size_t)n) {
      abortUpdate = true;
      break;
    }
    remaining -= n;
  }

  uint8_t digest[32];
  mbedtls_sha256_finish(&shaCtx, digest);
  mbedtls_sha256_free(&shaCtx);
  binHttp.end();

  char hexDigest[65];
  for (int i = 0; i < 32; i++) {
    snprintf(hexDigest + i * 2, 3, "%02x", digest[i]);
  }
  hexDigest[64] = '\0';

  if (abortUpdate || remaining != 0 || !hexEqualIgnoreCase(hexDigest, expectedSha)) {
    Serial.println("[OTA] Verification failed (SHA-256 mismatch or truncated stream). Aborting.");
    Update.abort();
    return;
  }

  if (Update.end(true)) {
    Serial.println("[OTA] Firmware verified and flashed cleanly. Rebooting...");
    delay(200);
    ESP.restart();
  } else {
    Serial.printf("[OTA] Update commit failed: %s\n", Update.errorString());
  }
}

// ------------------------------------------------------------------------------
// Arduino Setup
// ------------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(300);

  prefs.begin("weavesync", false);
  bootId = prefs.getUInt("bootId", 0) + 1;
  prefs.putUInt("bootId", bootId);
  prefs.end();

  // v1.4 carrier board fits external 22 kOhm pull-ups across all 6 channels.
  // GPIO 34-39 are input-only with no internal pull-ups.
  pinMode(PIN_PI_STRT, INPUT);
  pinMode(PIN_PI_PP, INPUT);
  pinMode(PIN_PI_WD, INPUT);
  pinMode(PIN_PI_FD, INPUT);
  pinMode(PIN_PI_LD, INPUT);
  pinMode(PIN_PI_RES, INPUT);

  initHardwarePcnt();

  WiFi.onEvent(onEthEvent);
  ETH.begin(ETH_PHY_ADDR, ETH_PHY_POWER, ETH_PHY_MDC, ETH_PHY_MDIO, ETH_PHY_TYPE, ETH_CLK_MODE);

  unsigned long startWait = millis();
  while (!eth_connected && (millis() - startWait < 3000)) {
    delay(50);
  }
  if (!eth_connected) {
    ETH.config(static_ip, gateway_ip, subnet_mask, dns_ip);
    if (ETH.linkUp()) eth_connected = true;
  }
  refreshIdentityFromMac();

  initWatchdog();

  unsigned long now = millis();
  stateChangeTimeMs = now;
  String isoNow = buildIsoTimestamp();
  stateChangeIso = isoNow.endsWith("Z") ? isoNow : "";
  lastHeartbeatMs = now;
  lastPcntSampleMs = now;
  lastOtaCheckMs = now;

  currentRunningState = isSignalActive(digitalRead(PIN_PI_STRT));
  prevRawStrt = currentRunningState;
  Serial.printf("[BOOT] FW:%s | Boot:%u | MAC:%s | Node:%s | IP:%s\n",
                FIRMWARE_VERSION, bootId,
                deviceMacRaw.c_str(), autoMachineId.c_str(),
                ETH.localIP().toString().c_str());
}

// ------------------------------------------------------------------------------
// Main Loop (20 Hz / 50 ms)
// ------------------------------------------------------------------------------
void loop() {
  esp_task_wdt_reset();
  unsigned long now = millis();

  // 1. Sample hardware PCNT cleanly every 1,000 ms (strict 1:1 pick count)
  if (now - lastPcntSampleMs >= PCNT_SAMPLE_INTERVAL_MS) {
    lastPcntSampleMs = now;
    int16_t hwPicks = 0;
    pcnt_get_counter_value(PCNT_UNIT_BEATUP, &hwPicks);
    pcnt_counter_clear(PCNT_UNIT_BEATUP);
    uint16_t delta = hwPicks > 0 ? (uint16_t)hwPicks : 0;

    totalPicks += delta;
    intervalPicks += delta;
    picksSinceLastStart += delta;

    rpmWindow[rpmWindowIdx] = delta;
    rpmWindowIdx = (rpmWindowIdx + 1) % 5;
    if (rpmWindowFilled < 5) rpmWindowFilled++;
    unsigned long sum5s = 0;
    for (uint8_t i = 0; i < rpmWindowFilled; i++) sum5s += rpmWindow[i];
    measuredRpm = (rpmWindowFilled > 0) ? ((sum5s * 60UL) / rpmWindowFilled) : 0;
  }

  // 2. Sample all 6 isolated v1.4 inputs
  bool aStrt = isSignalActive(digitalRead(PIN_PI_STRT));
  bool aPp   = isSignalActive(digitalRead(PIN_PI_PP));
  bool aWd   = isSignalActive(digitalRead(PIN_PI_WD));
  bool aFd   = isSignalActive(digitalRead(PIN_PI_FD));
  bool aLd   = isSignalActive(digitalRead(PIN_PI_LD));
  bool aRes  = isSignalActive(digitalRead(PIN_PI_RES));

  if (aFd) lastFdActiveMs = now;
  if (aWd) lastWdActiveMs = now;
  if (aLd) lastLdActiveMs = now;

  if (aWd != prevRawWd) {
    prevRawWd = aWd;
    recordPinTransition("PI_WD", aWd ? 1 : 0, now, stopDetectTimeMs);
  }
  if (aFd != prevRawFd) {
    prevRawFd = aFd;
    recordPinTransition("PI_FD", aFd ? 1 : 0, now, stopDetectTimeMs);
  }
  if (aLd != prevRawLd) {
    prevRawLd = aLd;
    recordPinTransition("PI_LD", aLd ? 1 : 0, now, stopDetectTimeMs);
  }
  if (aRes != prevRawRes) {
    prevRawRes = aRes;
    recordPinTransition("PI_RES", aRes ? 1 : 0, now, stopDetectTimeMs);
  }

  // 3. Detect immediate Run/Stop transition
  if (aStrt != currentRunningState) {
    currentRunningState = aStrt;
    stateChangeTimeMs = now;
    String isoNow = buildIsoTimestamp();
    stateChangeIso = isoNow.endsWith("Z") ? isoNow : "";
    recordPinTransition("PI_STRT", aStrt ? 1 : 0, now, stopDetectTimeMs);

    if (currentRunningState) {
      currentStopCategory = "";
      picksSinceLastStart = 0;
      stopDetectTimeMs = 0;
      pendingStopClassify = false;
      queueTelemetryFrame(true, "", aStrt, aPp, aWd, aFd, aLd, aRes);
      flushRingBuffer();
    } else {
      stopDetectTimeMs = now;
      stopEdgeDetectedMs = now;
      pendingStopClassify = true;
      bool inPreFd = aFd || ((lastFdActiveMs > 0) && (now - lastFdActiveMs <= 300UL));
      bool inPreWd = aWd || ((lastWdActiveMs > 0) && (now - lastWdActiveMs <= 300UL));
      bool inPreLd = aLd || ((lastLdActiveMs > 0) && (now - lastLdActiveMs <= 300UL));
      currentStopCategory = inPreFd ? "FILLING" : (inPreWd ? "WARP" : (inPreLd ? "SELVEDGE" : "OTHER"));
      queueTelemetryFrame(false, currentStopCategory, aStrt, aPp, aWd, aFd, aLd, aRes);
      flushRingBuffer();
    }
  }

  // 4. Close stop classification window [+1000 ms after stop edge] and push if refined
  if (!currentRunningState && pendingStopClassify && (now - stopEdgeDetectedMs >= 1000UL)) {
    pendingStopClassify = false;
    bool inWindowFd = (lastFdActiveMs > 0) && (now - lastFdActiveMs <= 1300UL);
    bool inWindowWd = (lastWdActiveMs > 0) && (now - lastWdActiveMs <= 1300UL);
    bool inWindowLd = (lastLdActiveMs > 0) && (now - lastLdActiveMs <= 1300UL);

    String refined = "OTHER";
    if (inWindowFd || aFd) refined = "FILLING";
    else if (inWindowWd || aWd) refined = "WARP";
    else if (inWindowLd || aLd) refined = "SELVEDGE";

    if (refined != currentStopCategory) {
      currentStopCategory = refined;
      queueTelemetryFrame(false, currentStopCategory, aStrt, aPp, aWd, aFd, aLd, aRes);
      flushRingBuffer();
    }
  }

  // 5. Periodic 5s heartbeat (keeps telemetry alive + flushes ring buffer)
  if (now - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = now;
    unsigned long sendDelta = intervalPicks;
    queueTelemetryFrame(currentRunningState, currentStopCategory, aStrt, aPp, aWd, aFd, aLd, aRes);
    flushRingBuffer();
    Serial.printf(
        "[NODE %s] ETH:%s IP:%s MAC:%s | PINS(STRT=%d PP=%d WD=%d FD=%d LD=%d RES=%d) | dPicks:%lu RPM:%lu Buf:%u HTTP:%d\n",
        autoMachineId.c_str(),
        ETH.linkUp() ? "UP" : "DOWN",
        ETH.localIP().toString().c_str(),
        deviceMacRaw.c_str(),
        aStrt ? 1 : 0, aPp ? 1 : 0, aWd ? 1 : 0, aFd ? 1 : 0, aLd ? 1 : 0, aRes ? 1 : 0,
        sendDelta, currentRunningState ? measuredRpm : 0, s_ringCount, lastHttpStatus);
  }

  // 6. Pull-based HTTP OTA check (once after boot + every 6 hours)
  if ((!bootOtaChecked && (ETH.linkUp() || eth_connected)) || (now - lastOtaCheckMs >= OTA_CHECK_INTERVAL_MS)) {
    bootOtaChecked = true;
    lastOtaCheckMs = now;
    checkForOtaUpdate();
  }

  delay(50);
}

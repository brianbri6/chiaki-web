// chiaki-webd: headless chiaki-ng session that relays the PS5's encoded
// video/audio over stdout and takes controller input on stdin.
// The Node server (server/server.js) spawns one of these per browser session.
//
// Subcommands:
//   chiaki-webd stream   --host IP --regist-key HEX --morning HEX [--res 720] [--fps 60]
//                        [--bitrate KBPS] [--codec h264|h265|h265hdr] [--login-pin 1234]
//                        [--packet-loss-max 0.05] [--no-idr-on-fec] [--haptics-audio]
//   chiaki-webd regist   --host IP --account-id BASE64 --pin 12345678 [--console-pin 1234] [--broadcast]
//   chiaki-webd wake     --host IP --regist-key HEX
//   chiaki-webd discover --host IP          (one console)
//   chiaki-webd discover --broadcast        (every PS5 on the LAN, one JSON line each)
//
// stdout/stdin framing: [u8 type][u32 little-endian length][payload]
//   out 1 VIDEO   [u8 flags: bit0 keyframe, bit1 recovered][u32 frames_lost][annex-b data]
//   out 2 AUDIO   raw opus packet
//   out 3 EVENT   JSON text
//   out 4 HAPTICS raw DualSense haptics audio: stereo s16le @ 3000 Hz (only with --haptics-audio)
//   in  1 PAD     see struct PadMsg
//   in  2 MOTION  6 x float32: gyro xyz (rad/s), accel xyz (g)
//   in  3 COMMAND JSON text: {"cmd":"idr"|"stop"|"home"|"sleep"|"pin"|"mic","pin":"1234","on":true}
//   in  4 MIC     mono s16le @ 16 kHz from the browser; upsampled to 48 kHz stereo and Opus-encoded
//                 here with chiaki's encoder, exactly as chiaki-ng desktop sends the microphone
//
// SPDX-License-Identifier: AGPL-3.0-only (links chiaki-ng's lib, same license)

#include <chiaki/session.h>
#include <chiaki/regist.h>
#include <chiaki/discovery.h>
#include <chiaki/controller.h>
#include <chiaki/orientation.h>
#include <chiaki/base64.h>
#include <chiaki/time.h>
#include <chiaki/thread.h>
#include <chiaki/opusencoder.h>

#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <pthread.h>
#include <netdb.h>
#include <arpa/inet.h>
#include <signal.h>
#include <time.h>

enum { OUT_VIDEO = 1, OUT_AUDIO = 2, OUT_EVENT = 3, OUT_HAPTICS = 4 };
enum { IN_PAD = 1, IN_MOTION = 2, IN_COMMAND = 3, IN_MIC = 4 };

static ChiakiLog g_log;
static pthread_mutex_t g_out_mutex = PTHREAD_MUTEX_INITIALIZER;

// ---------------------------------------------------------------- output

static void write_frame(uint8_t type, const void *hdr, size_t hdr_len, const void *data, size_t data_len)
{
	uint32_t len = (uint32_t)(hdr_len + data_len);
	uint8_t head[5] = { type, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff, (len >> 24) & 0xff };
	pthread_mutex_lock(&g_out_mutex);
	fwrite(head, 1, sizeof(head), stdout);
	if(hdr_len)
		fwrite(hdr, 1, hdr_len, stdout);
	if(data_len)
		fwrite(data, 1, data_len, stdout);
	fflush(stdout);
	pthread_mutex_unlock(&g_out_mutex);
}

static void emit_event(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void emit_event(const char *fmt, ...)
{
	char buf[1024];
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);
	if(n < 0)
		return;
	if((size_t)n >= sizeof(buf))
		n = sizeof(buf) - 1;
	write_frame(OUT_EVENT, NULL, 0, buf, (size_t)n);
}

static void json_escape(char *dst, size_t dst_size, const char *src)
{
	size_t j = 0;
	for(size_t i = 0; src && src[i] && j + 7 < dst_size; i++)
	{
		unsigned char c = (unsigned char)src[i];
		if(c == '"' || c == '\\') { dst[j++] = '\\'; dst[j++] = (char)c; }
		else if(c < 0x20) j += (size_t)snprintf(dst + j, dst_size - j, "\\u%04x", c);
		else dst[j++] = (char)c;
	}
	dst[j] = '\0';
}

// ---------------------------------------------------------------- helpers

static int hex_to_bytes(const char *hex, uint8_t *out, size_t out_size)
{
	size_t len = strlen(hex);
	if(len != out_size * 2)
		return -1;
	for(size_t i = 0; i < out_size; i++)
	{
		unsigned int v;
		if(sscanf(hex + 2 * i, "%2x", &v) != 1)
			return -1;
		out[i] = (uint8_t)v;
	}
	return 0;
}

static void bytes_to_hex(const uint8_t *in, size_t n, char *out)
{
	for(size_t i = 0; i < n; i++)
		sprintf(out + 2 * i, "%02x", in[i]);
	out[2 * n] = '\0';
}

static const char *arg_get(int argc, char **argv, const char *name, const char *def)
{
	for(int i = 2; i < argc - 1; i++)
		if(strcmp(argv[i], name) == 0)
			return argv[i + 1];
	return def;
}

static bool arg_flag(int argc, char **argv, const char *name)
{
	for(int i = 2; i < argc; i++)
		if(strcmp(argv[i], name) == 0)
			return true;
	return false;
}

// regist key is stored as 16 raw bytes; the wakeup credential is its ASCII
// content (up to 8 hex chars) parsed as hex, same as chiaki's CLI.
static uint64_t regist_key_credential(const uint8_t key[CHIAKI_SESSION_AUTH_SIZE])
{
	char ascii[CHIAKI_SESSION_AUTH_SIZE + 1];
	memcpy(ascii, key, CHIAKI_SESSION_AUTH_SIZE);
	ascii[CHIAKI_SESSION_AUTH_SIZE] = '\0';
	return (uint64_t)strtoull(ascii, NULL, 16);
}

// ---------------------------------------------------------------- video

typedef struct
{
	bool h265;
	uint8_t *header;      // parameter sets (SPS/PPS or VPS/SPS/PPS)
	size_t header_size;
} VideoState;

static VideoState g_video;

// Iterate Annex B NAL units; returns NAL type of each via callback-style scan.
// Sets *has_slice if a VCL NAL is present and *is_key if it is an IDR/IRAP.
static void scan_nals(const uint8_t *buf, size_t size, bool h265, bool *has_slice, bool *is_key)
{
	*has_slice = false;
	*is_key = false;
	for(size_t i = 0; i + 3 < size; i++)
	{
		if(buf[i] != 0 || buf[i + 1] != 0)
			continue;
		size_t start;
		if(buf[i + 2] == 1)
			start = i + 3;
		else if(buf[i + 2] == 0 && i + 4 < size && buf[i + 3] == 1)
			start = i + 4;
		else
			continue;
		if(start >= size)
			break;
		int type = h265 ? ((buf[start] >> 1) & 0x3f) : (buf[start] & 0x1f);
		if(h265)
		{
			if(type <= 31)
			{
				*has_slice = true;
				if(type >= 16 && type <= 23)
					*is_key = true;
			}
		}
		else
		{
			if(type >= 1 && type <= 5)
			{
				*has_slice = true;
				if(type == 5)
					*is_key = true;
			}
		}
		i = start;
		// Only the first slice matters for keyframe detection; stop scanning
		// large frames once a slice is found to keep this cheap.
		if(*has_slice)
			break;
	}
}

static bool video_cb(uint8_t *buf, size_t buf_size, int32_t frames_lost, bool frame_recovered, void *user)
{
	(void)user;
	bool has_slice, is_key;
	scan_nals(buf, buf_size, g_video.h265, &has_slice, &is_key);

	if(!has_slice)
	{
		// Parameter-set-only sample (sent on stream/profile start). Keep it and
		// prepend it to every keyframe so the browser decoder can (re)configure.
		uint8_t *h = realloc(g_video.header, buf_size);
		if(!h)
			return false;
		memcpy(h, buf, buf_size);
		g_video.header = h;
		g_video.header_size = buf_size;
		return true;
	}

	uint8_t hdr[5];
	hdr[0] = (is_key ? 1 : 0) | (frame_recovered ? 2 : 0);
	uint32_t lost = frames_lost < 0 ? 0 : (uint32_t)frames_lost;
	hdr[1] = lost & 0xff; hdr[2] = (lost >> 8) & 0xff; hdr[3] = (lost >> 16) & 0xff; hdr[4] = (lost >> 24) & 0xff;

	if(is_key && g_video.header_size)
	{
		// one contiguous write: [hdr][param sets][frame]
		size_t total = g_video.header_size + buf_size;
		uint8_t *tmp = malloc(total);
		if(!tmp)
			return false;
		memcpy(tmp, g_video.header, g_video.header_size);
		memcpy(tmp + g_video.header_size, buf, buf_size);
		write_frame(OUT_VIDEO, hdr, sizeof(hdr), tmp, total);
		free(tmp);
	}
	else
		write_frame(OUT_VIDEO, hdr, sizeof(hdr), buf, buf_size);
	return true;
}

// ---------------------------------------------------------------- audio

static void audio_header_cb(ChiakiAudioHeader *header, void *user)
{
	(void)user;
	emit_event("{\"type\":\"audio_header\",\"channels\":%u,\"rate\":%u,\"frame_size\":%u}",
		header->channels, header->rate, header->frame_size);
}

static void audio_frame_cb(uint8_t *buf, size_t buf_size, void *user)
{
	(void)user;
	write_frame(OUT_AUDIO, NULL, 0, buf, buf_size);
}

// ---------------------------------------------------------------- haptics -> rumble
// PS5 games that support the DualSense send vibration as a stereo 16-bit
// "haptics audio" stream instead of (or as well as) rumble events. A browser
// can't play that on the controller's actuators, so convert it to rumble the
// same way chiaki-ng's desktop app does for non-DualSense pads
// (StreamSession::PushHapticsFrame / ConnectRumbleHaptics):
//   per frame: strength = max(avg|L|*2, avg|R|*2), ignored below 100
//   every 30 ms: average of up to 3 queued frames -> one rumble update
// Intensity (Rumble Haptics setting) is applied in the browser.

#define HAPTIC_RUMBLE_MIN_STRENGTH 100
#define RUMBLE_HAPTICS_PACKETS_PER_RUMBLE 3
#define HAPTIC_QUEUE 64

static pthread_mutex_t g_haptic_mutex = PTHREAD_MUTEX_INITIALIZER;
static uint16_t g_haptic_queue[HAPTIC_QUEUE];
static int g_haptic_head = 0, g_haptic_count = 0;
static volatile bool g_haptic_run = false;
// --haptics-audio: the browser plays the haptics stream on a USB DualSense's
// audio channels 3/4 (like chiaki-ng desktop), so forward it raw and don't
// also convert it to rumble (chiaki-ng skips rumble haptics once haptics_output is open)
static bool g_haptics_audio = false;

static void haptics_frame_cb(uint8_t *buf, size_t buf_size, void *user)
{
	(void)user;
	const size_t sample = 2 * sizeof(int16_t);
	if(buf_size == 0 || buf_size % sample)
		return;
	if(g_haptics_audio)
	{
		write_frame(OUT_HAPTICS, NULL, 0, buf, buf_size);
		return;
	}
	size_t n = buf_size / sample;
	uint32_t suml = 0, sumr = 0;
	for(size_t i = 0; i < n; i++)
	{
		int16_t l, r;
		memcpy(&l, buf + i * sample, sizeof(l));
		memcpy(&r, buf + i * sample + sizeof(l), sizeof(r));
		suml += (uint32_t)abs(l) * 2;
		sumr += (uint32_t)abs(r) * 2;
	}
	uint32_t left = suml / n, right = sumr / n;
	if(left <= HAPTIC_RUMBLE_MIN_STRENGTH) left = 0;
	if(right <= HAPTIC_RUMBLE_MIN_STRENGTH) right = 0;
	if(!left && !right)
		return; // like chiaki-ng: silent frames aren't queued
	uint32_t strength = left > right ? left : right;
	if(strength > UINT16_MAX) strength = UINT16_MAX;
	pthread_mutex_lock(&g_haptic_mutex);
	if(g_haptic_count == HAPTIC_QUEUE) // drop oldest rather than lag behind
	{
		g_haptic_head = (g_haptic_head + 1) % HAPTIC_QUEUE;
		g_haptic_count--;
	}
	g_haptic_queue[(g_haptic_head + g_haptic_count) % HAPTIC_QUEUE] = (uint16_t)strength;
	g_haptic_count++;
	pthread_mutex_unlock(&g_haptic_mutex);
}

static void *haptic_rumble_thread(void *arg)
{
	(void)arg;
	bool on = false;
	while(g_haptic_run)
	{
		struct timespec ts = { 0, RUMBLE_HAPTICS_PACKETS_PER_RUMBLE * 10 * 1000 * 1000 };
		nanosleep(&ts, NULL);
		uint32_t sum = 0;
		pthread_mutex_lock(&g_haptic_mutex);
		for(int i = 0; i < RUMBLE_HAPTICS_PACKETS_PER_RUMBLE && g_haptic_count > 0; i++)
		{
			sum += g_haptic_queue[g_haptic_head];
			g_haptic_head = (g_haptic_head + 1) % HAPTIC_QUEUE;
			g_haptic_count--;
		}
		pthread_mutex_unlock(&g_haptic_mutex);
		uint32_t strength = sum / RUMBLE_HAPTICS_PACKETS_PER_RUMBLE;
		if(strength > 0 || on)
			emit_event("{\"type\":\"haptic_rumble\",\"strength\":%u}", strength);
		on = strength > 0;
	}
	return NULL;
}

// ---------------------------------------------------------------- session events

static ChiakiSession g_session;
static char g_login_pin[8] = "";
static pthread_mutex_t g_state_mutex = PTHREAD_MUTEX_INITIALIZER;
static ChiakiControllerState g_pad;
static ChiakiOrientationTracker g_orient;
static ChiakiAccelNewZero g_accel_zero, g_real_accel;
static float g_last_accel[3] = { 0.0f, 1.0f, 0.0f };

static void event_cb(ChiakiEvent *event, void *user)
{
	(void)user;
	char esc[256];
	switch(event->type)
	{
		case CHIAKI_EVENT_CONNECTED:
			emit_event("{\"type\":\"connected\",\"codec\":\"%s\"}", g_video.h265 ? "h265" : "h264");
			break;
		case CHIAKI_EVENT_LOGIN_PIN_REQUEST:
			// Same as chiaki-ng: a saved console PIN is entered automatically,
			// but if the PS5 says it was wrong, ask the user instead.
			if(!event->login_pin_request.pin_incorrect && g_login_pin[0])
			{
				chiaki_session_set_login_pin(&g_session, (const uint8_t *)g_login_pin, strlen(g_login_pin));
				break;
			}
			emit_event("{\"type\":\"login_pin\",\"incorrect\":%s}", event->login_pin_request.pin_incorrect ? "true" : "false");
			break;
		case CHIAKI_EVENT_NICKNAME_RECEIVED:
			json_escape(esc, sizeof(esc), event->server_nickname);
			emit_event("{\"type\":\"nickname\",\"name\":\"%s\"}", esc);
			break;
		case CHIAKI_EVENT_QUIT:
			json_escape(esc, sizeof(esc), event->quit.reason_str ? event->quit.reason_str : "");
			emit_event("{\"type\":\"quit\",\"reason\":\"%s\",\"detail\":\"%s\",\"error\":%s}",
				chiaki_quit_reason_string(event->quit.reason), esc,
				chiaki_quit_reason_is_error(event->quit.reason) ? "true" : "false");
			break;
		case CHIAKI_EVENT_RUMBLE:
			emit_event("{\"type\":\"rumble\",\"left\":%u,\"right\":%u}", event->rumble.left, event->rumble.right);
			break;
		case CHIAKI_EVENT_TRIGGER_EFFECTS:
		{
			char l[32], r[32];
			bytes_to_hex(event->trigger_effects.left, 10, l);
			bytes_to_hex(event->trigger_effects.right, 10, r);
			emit_event("{\"type\":\"triggers\",\"type_left\":%u,\"left\":\"%s\",\"type_right\":%u,\"right\":\"%s\"}",
				event->trigger_effects.type_left, l, event->trigger_effects.type_right, r);
			break;
		}
		case CHIAKI_EVENT_LED_COLOR:
			emit_event("{\"type\":\"led\",\"r\":%u,\"g\":%u,\"b\":%u}",
				event->led_state[0], event->led_state[1], event->led_state[2]);
			break;
		case CHIAKI_EVENT_PLAYER_INDEX:
			emit_event("{\"type\":\"player_index\",\"index\":%u}", event->player_index);
			break;
		case CHIAKI_EVENT_MOTION_RESET:
			pthread_mutex_lock(&g_state_mutex);
			chiaki_accel_new_zero_set_active(&g_accel_zero, g_last_accel[0], g_last_accel[1], g_last_accel[2], false);
			chiaki_orientation_tracker_init(&g_orient);
			pthread_mutex_unlock(&g_state_mutex);
			break;
		case CHIAKI_EVENT_VIDEO_FEC_FAILURE:
			if(!event->video_fec_failure.idr_request_sent)
				chiaki_session_request_idr(&g_session);
			break;
		default:
			break;
	}
}

// ---------------------------------------------------------------- microphone
// chiaki-ng: chiaki_audio_header_set(2 ch, 16 bit, 48000 Hz, 480 samples) ->
// chiaki_opus_encoder_header(); every 10 ms frame -> chiaki_opus_encoder_frame().
#define MIC_SAMPLES 480 // 10 ms at 48 kHz, chiaki-ng's MICROPHONE_SAMPLES

static ChiakiOpusEncoder g_mic_enc;
static bool g_mic_ready = false, g_mic_connected = false, g_mic_on = false;
static int16_t g_mic_frame[MIC_SAMPLES * 2];
static int g_mic_fill = 0;
static int16_t g_mic_prev = 0;
static pthread_mutex_t g_mic_mutex = PTHREAD_MUTEX_INITIALIZER;

static void mic_set(bool on)
{
	pthread_mutex_lock(&g_mic_mutex);
	if(on && !g_mic_connected)
	{
		chiaki_session_connect_microphone(&g_session);
		g_mic_connected = true;
	}
	if(g_mic_connected && on != g_mic_on)
	{
		// chiaki's flag means "currently muted": true -> sends unmute (see ctrl_message_toggle_microphone)
		chiaki_session_toggle_microphone(&g_session, on);
		g_mic_on = on;
		g_mic_fill = 0;
	}
	pthread_mutex_unlock(&g_mic_mutex);
	emit_event("{\"type\":\"mic\",\"on\":%s}", on ? "true" : "false");
}

static void handle_mic(const uint8_t *buf, size_t len)
{
	pthread_mutex_lock(&g_mic_mutex);
	if(!g_mic_ready || !g_mic_on)
	{
		pthread_mutex_unlock(&g_mic_mutex);
		return;
	}
	size_t n = len / 2;
	for(size_t i = 0; i < n; i++)
	{
		int16_t x;
		memcpy(&x, buf + 2 * i, 2);
		// 16 kHz -> 48 kHz, linear interpolation, mono -> both channels
		for(int k = 1; k <= 3; k++)
		{
			int16_t v = (int16_t)(g_mic_prev + ((int32_t)x - g_mic_prev) * k / 3);
			g_mic_frame[2 * g_mic_fill] = v;
			g_mic_frame[2 * g_mic_fill + 1] = v;
			if(++g_mic_fill == MIC_SAMPLES)
			{
				chiaki_opus_encoder_frame(g_mic_frame, &g_mic_enc);
				g_mic_fill = 0;
			}
		}
		g_mic_prev = x;
	}
	pthread_mutex_unlock(&g_mic_mutex);
}

// ---------------------------------------------------------------- input

#pragma pack(push, 1)
typedef struct
{
	uint32_t buttons;       // ChiakiControllerButton bitmask (+ analog L2/R2 bits)
	uint8_t l2, r2;
	int16_t lx, ly, rx, ry;
	struct { uint8_t active; uint16_t x, y; } touch[2]; // PS5 touchpad: x 0..1919, y 0..1079
} PadMsg;
#pragma pack(pop)

static int8_t g_touch_ids[2] = { -1, -1 };

static void handle_pad(const uint8_t *buf, size_t len)
{
	if(len < sizeof(PadMsg))
		return;
	PadMsg m;
	memcpy(&m, buf, sizeof(m)); // little-endian on both x86_64 and arm64
	pthread_mutex_lock(&g_state_mutex);
	g_pad.buttons = m.buttons;
	g_pad.l2_state = m.l2;
	g_pad.r2_state = m.r2;
	g_pad.left_x = m.lx; g_pad.left_y = m.ly;
	g_pad.right_x = m.rx; g_pad.right_y = m.ry;
	for(int i = 0; i < 2; i++)
	{
		if(m.touch[i].active)
		{
			if(g_touch_ids[i] < 0)
				g_touch_ids[i] = chiaki_controller_state_start_touch(&g_pad, m.touch[i].x, m.touch[i].y);
			else
				chiaki_controller_state_set_touch_pos(&g_pad, (uint8_t)g_touch_ids[i], m.touch[i].x, m.touch[i].y);
		}
		else if(g_touch_ids[i] >= 0)
		{
			chiaki_controller_state_stop_touch(&g_pad, (uint8_t)g_touch_ids[i]);
			g_touch_ids[i] = -1;
		}
	}
	ChiakiControllerState s = g_pad;
	pthread_mutex_unlock(&g_state_mutex);
	chiaki_session_set_controller_state(&g_session, &s);
}

static void handle_motion(const uint8_t *buf, size_t len)
{
	if(len < 6 * sizeof(float))
		return;
	float v[6];
	memcpy(v, buf, sizeof(v));
	pthread_mutex_lock(&g_state_mutex);
	g_last_accel[0] = v[3]; g_last_accel[1] = v[4]; g_last_accel[2] = v[5];
	chiaki_accel_new_zero_set_active(&g_real_accel, v[3], v[4], v[5], true);
	chiaki_orientation_tracker_update(&g_orient, v[0], v[1], v[2], v[3], v[4], v[5],
		&g_accel_zero, false, (uint32_t)chiaki_time_now_monotonic_us());
	chiaki_orientation_tracker_apply_to_controller_state(&g_orient, &g_pad);
	ChiakiControllerState s = g_pad;
	pthread_mutex_unlock(&g_state_mutex);
	chiaki_session_set_controller_state(&g_session, &s);
}

// Tiny JSON field extraction; commands are generated by our own server.
static bool json_str(const char *json, const char *key, char *out, size_t out_size)
{
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(json, pat);
	if(!p) return false;
	p = strchr(p + strlen(pat), '"');
	if(!p) return false;
	p++;
	size_t i = 0;
	while(*p && *p != '"' && i + 1 < out_size)
		out[i++] = *p++;
	out[i] = '\0';
	return true;
}

static void handle_command(const uint8_t *buf, size_t len)
{
	char json[512], cmd[32] = "", pin[16] = "";
	if(len >= sizeof(json)) len = sizeof(json) - 1;
	memcpy(json, buf, len);
	json[len] = '\0';
	json_str(json, "cmd", cmd, sizeof(cmd));
	if(strcmp(cmd, "idr") == 0)
		chiaki_session_request_idr(&g_session);
	else if(strcmp(cmd, "stop") == 0)
		chiaki_session_stop(&g_session);
	else if(strcmp(cmd, "home") == 0)
		chiaki_session_go_home(&g_session);
	else if(strcmp(cmd, "sleep") == 0)
		chiaki_session_goto_bed(&g_session);
	else if(strcmp(cmd, "mic") == 0)
		mic_set(strstr(json, "\"on\":true") != NULL);
	else if(strcmp(cmd, "pin") == 0 && json_str(json, "pin", pin, sizeof(pin)))
		chiaki_session_set_login_pin(&g_session, (const uint8_t *)pin, strlen(pin));
}

static bool read_exact(uint8_t *buf, size_t n)
{
	size_t got = 0;
	while(got < n)
	{
		size_t r = fread(buf + got, 1, n - got, stdin);
		if(r == 0)
			return false;
		got += r;
	}
	return true;
}

static void *stdin_thread(void *arg)
{
	(void)arg;
	uint8_t head[5];
	uint8_t *buf = NULL;
	size_t cap = 0;
	while(read_exact(head, sizeof(head)))
	{
		uint32_t len = head[1] | (head[2] << 8) | (head[3] << 16) | ((uint32_t)head[4] << 24);
		if(len > 65536)
			break;
		if(len > cap)
		{
			uint8_t *nb = realloc(buf, len);
			if(!nb) break;
			buf = nb; cap = len;
		}
		if(len && !read_exact(buf, len))
			break;
		switch(head[0])
		{
			case IN_PAD: handle_pad(buf, len); break;
			case IN_MOTION: handle_motion(buf, len); break;
			case IN_COMMAND: handle_command(buf, len); break;
			case IN_MIC: handle_mic(buf, len); break;
			default: break;
		}
	}
	free(buf);
	// Browser went away: end the session so the PS5 is freed immediately.
	chiaki_session_stop(&g_session);
	return NULL;
}

// ---------------------------------------------------------------- subcommands

static int cmd_stream(int argc, char **argv)
{
	const char *host = arg_get(argc, argv, "--host", NULL);
	const char *regist_hex = arg_get(argc, argv, "--regist-key", NULL);
	const char *morning_hex = arg_get(argc, argv, "--morning", NULL);
	int res = atoi(arg_get(argc, argv, "--res", "720"));
	int fps = atoi(arg_get(argc, argv, "--fps", "60"));
	int bitrate = atoi(arg_get(argc, argv, "--bitrate", "0"));
	const char *codec = arg_get(argc, argv, "--codec", "h264");
	const char *login_pin = arg_get(argc, argv, "--login-pin", "");
	double loss_max = atof(arg_get(argc, argv, "--packet-loss-max", "0.05"));
	if(strlen(login_pin) == 4 && strspn(login_pin, "0123456789") == 4)
		snprintf(g_login_pin, sizeof(g_login_pin), "%s", login_pin);
	if(!(loss_max > 0.0 && loss_max <= 1.0))
		loss_max = 0.05;
	if(!host || !regist_hex || !morning_hex)
	{
		fprintf(stderr, "stream: --host, --regist-key and --morning are required\n");
		return 2;
	}

	ChiakiConnectInfo info;
	memset(&info, 0, sizeof(info));
	info.ps5 = true;
	info.host = host;
	if(hex_to_bytes(regist_hex, (uint8_t *)info.regist_key, sizeof(info.regist_key)) < 0 ||
		hex_to_bytes(morning_hex, info.morning, sizeof(info.morning)) < 0)
	{
		fprintf(stderr, "stream: regist key and morning must be 32 hex chars each\n");
		return 2;
	}

	ChiakiVideoResolutionPreset rp =
		res <= 360 ? CHIAKI_VIDEO_RESOLUTION_PRESET_360p :
		res <= 540 ? CHIAKI_VIDEO_RESOLUTION_PRESET_540p :
		res <= 720 ? CHIAKI_VIDEO_RESOLUTION_PRESET_720p : CHIAKI_VIDEO_RESOLUTION_PRESET_1080p;
	chiaki_connect_video_profile_preset(&info.video_profile, rp,
		fps <= 30 ? CHIAKI_VIDEO_FPS_PRESET_30 : CHIAKI_VIDEO_FPS_PRESET_60);
	if(bitrate > 0)
		info.video_profile.bitrate = (unsigned int)(bitrate < 2000 ? 2000 : bitrate); // chiaki-ng's minimum
	if(strcmp(codec, "h265") == 0)
		info.video_profile.codec = CHIAKI_CODEC_H265;
	else if(strcmp(codec, "h265hdr") == 0)
		info.video_profile.codec = CHIAKI_CODEC_H265_HDR;
	else
		info.video_profile.codec = CHIAKI_CODEC_H264;
	g_video.h265 = chiaki_codec_is_h265(info.video_profile.codec);

	info.video_profile_auto_downgrade = true;
	info.enable_keyboard = false;
	info.enable_dualsense = true;
	info.packet_loss_max = loss_max;
	info.enable_idr_on_fec_failure = !arg_flag(argc, argv, "--no-idr-on-fec");
	g_haptics_audio = arg_flag(argc, argv, "--haptics-audio");
	info.auto_regist = false;
	info.holepunch_session = NULL;

	chiaki_controller_state_set_idle(&g_pad);
	chiaki_orientation_tracker_init(&g_orient);
	chiaki_accel_new_zero_set_inactive(&g_accel_zero, false);
	chiaki_accel_new_zero_set_inactive(&g_real_accel, true);

	ChiakiErrorCode err = chiaki_session_init(&g_session, &info, &g_log);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_event("{\"type\":\"quit\",\"reason\":\"init failed\",\"detail\":\"%s\",\"error\":true}", chiaki_error_string(err));
		return 1;
	}

	ChiakiAudioSink audio_sink = { 0 };
	audio_sink.header_cb = audio_header_cb;
	audio_sink.frame_cb = audio_frame_cb;
	chiaki_session_set_audio_sink(&g_session, &audio_sink);
	chiaki_opus_encoder_init(&g_mic_enc, &g_log);
	ChiakiAudioHeader mic_header;
	chiaki_audio_header_set(&mic_header, 2, 16, MIC_SAMPLES * 100, MIC_SAMPLES);
	chiaki_opus_encoder_header(&mic_header, &g_mic_enc, &g_session);
	g_mic_ready = g_mic_enc.opus_encoder != NULL;

	ChiakiAudioSink haptics_sink = { 0 };
	haptics_sink.frame_cb = haptics_frame_cb;
	chiaki_session_set_haptics_sink(&g_session, &haptics_sink);
	chiaki_session_set_video_sample_cb(&g_session, video_cb, NULL);
	chiaki_session_set_event_cb(&g_session, event_cb, NULL);

	emit_event("{\"type\":\"starting\",\"width\":%u,\"height\":%u,\"fps\":%u,\"bitrate\":%u,\"codec\":\"%s\"}",
		info.video_profile.width, info.video_profile.height, info.video_profile.max_fps,
		info.video_profile.bitrate, chiaki_codec_name(info.video_profile.codec));

	err = chiaki_session_start(&g_session);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_event("{\"type\":\"quit\",\"reason\":\"start failed\",\"detail\":\"%s\",\"error\":true}", chiaki_error_string(err));
		chiaki_session_fini(&g_session);
		return 1;
	}

	pthread_t in_thread;
	pthread_create(&in_thread, NULL, stdin_thread, NULL);
	pthread_detach(in_thread);
	pthread_t hr_thread;
	g_haptic_run = true;
	pthread_create(&hr_thread, NULL, haptic_rumble_thread, NULL);

	chiaki_session_join(&g_session);
	g_haptic_run = false;
	pthread_join(hr_thread, NULL);
	pthread_mutex_lock(&g_mic_mutex);
	g_mic_ready = false;
	chiaki_opus_encoder_fini(&g_mic_enc);
	pthread_mutex_unlock(&g_mic_mutex);
	chiaki_session_fini(&g_session);
	free(g_video.header);
	return 0;
}

typedef struct
{
	pthread_mutex_t mutex;
	pthread_cond_t cond;
	bool done;
	int rc;
} RegistWait;

static void regist_cb(ChiakiRegistEvent *event, void *user)
{
	RegistWait *w = user;
	if(event->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_SUCCESS)
	{
		ChiakiRegisteredHost *h = event->registered_host;
		char key_hex[CHIAKI_SESSION_AUTH_SIZE * 2 + 1], morning_hex[0x10 * 2 + 1], nick[64];
		bytes_to_hex((const uint8_t *)h->rp_regist_key, CHIAKI_SESSION_AUTH_SIZE, key_hex);
		bytes_to_hex(h->rp_key, sizeof(h->rp_key), morning_hex);
		json_escape(nick, sizeof(nick), h->server_nickname);
		printf("{\"ok\":true,\"nickname\":\"%s\",\"regist_key\":\"%s\",\"morning\":\"%s\","
			"\"mac\":\"%02x:%02x:%02x:%02x:%02x:%02x\"}\n",
			nick, key_hex, morning_hex,
			h->server_mac[0], h->server_mac[1], h->server_mac[2], h->server_mac[3], h->server_mac[4], h->server_mac[5]);
		w->rc = 0;
	}
	else
	{
		printf("{\"ok\":false,\"error\":\"%s\"}\n",
			event->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_CANCELED ? "canceled" : "failed (check PIN, account ID, and that the PS5 is on the pairing screen)");
		w->rc = 1;
	}
	fflush(stdout);
	pthread_mutex_lock(&w->mutex);
	w->done = true;
	pthread_cond_signal(&w->cond);
	pthread_mutex_unlock(&w->mutex);
}

static int cmd_regist(int argc, char **argv)
{
	const char *host = arg_get(argc, argv, "--host", NULL);
	const char *account = arg_get(argc, argv, "--account-id", NULL);
	const char *pin = arg_get(argc, argv, "--pin", NULL);
	if(!host && arg_flag(argc, argv, "--broadcast"))
		host = "255.255.255.255";
	if(!host || !account || !pin)
	{
		fprintf(stderr, "regist: --host (or --broadcast), --account-id (base64) and --pin are required\n");
		return 2;
	}
	ChiakiRegistInfo info;
	memset(&info, 0, sizeof(info));
	info.target = CHIAKI_TARGET_PS5_1;
	info.host = host;
	info.broadcast = arg_flag(argc, argv, "--broadcast");
	if(info.broadcast)
		info.host = "255.255.255.255";
	info.psn_online_id = NULL;
	size_t acc_size = sizeof(info.psn_account_id);
	if(chiaki_base64_decode(account, strlen(account), info.psn_account_id, &acc_size) != CHIAKI_ERR_SUCCESS
		|| acc_size != CHIAKI_PSN_ACCOUNT_ID_SIZE)
	{
		fprintf(stderr, "regist: account id must be base64 of 8 bytes\n");
		return 2;
	}
	info.pin = (uint32_t)strtoul(pin, NULL, 10);
	info.console_pin = (uint32_t)strtoul(arg_get(argc, argv, "--console-pin", "0"), NULL, 10);
	info.holepunch_info = NULL;

	RegistWait w = { PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, false, 1 };
	ChiakiRegist regist;
	if(chiaki_regist_start(&regist, &g_log, &info, regist_cb, &w) != CHIAKI_ERR_SUCCESS)
	{
		printf("{\"ok\":false,\"error\":\"could not start registration\"}\n");
		return 1;
	}
	pthread_mutex_lock(&w.mutex);
	while(!w.done)
		pthread_cond_wait(&w.cond, &w.mutex);
	pthread_mutex_unlock(&w.mutex);
	chiaki_regist_fini(&regist);
	return w.rc;
}

static int cmd_wake(int argc, char **argv)
{
	const char *host = arg_get(argc, argv, "--host", NULL);
	const char *regist_hex = arg_get(argc, argv, "--regist-key", NULL);
	uint8_t key[CHIAKI_SESSION_AUTH_SIZE];
	if(!host || !regist_hex || hex_to_bytes(regist_hex, key, sizeof(key)) < 0)
	{
		fprintf(stderr, "wake: --host and --regist-key (32 hex) are required\n");
		return 2;
	}
	ChiakiErrorCode err = chiaki_discovery_wakeup(&g_log, NULL, host, regist_key_credential(key), true);
	printf("{\"ok\":%s}\n", err == CHIAKI_ERR_SUCCESS ? "true" : "false");
	return err == CHIAKI_ERR_SUCCESS ? 0 : 1;
}

static pthread_mutex_t g_disc_mutex = PTHREAD_MUTEX_INITIALIZER;
static char g_seen_ids[16][32];
static int g_seen_count = 0;

static void discovery_cb(ChiakiDiscoveryHost *host, void *user)
{
	bool *ps5_only = user;
	if(*ps5_only && host->system_version && !chiaki_target_is_ps5(chiaki_discovery_host_system_version_target(host)))
		return;
	const char *id = host->host_id ? host->host_id : "";
	pthread_mutex_lock(&g_disc_mutex);
	for(int i = 0; i < g_seen_count; i++)
		if(strcmp(g_seen_ids[i], id) == 0) { pthread_mutex_unlock(&g_disc_mutex); return; }
	if(g_seen_count < 16)
		snprintf(g_seen_ids[g_seen_count++], sizeof(g_seen_ids[0]), "%s", id);
	char name[128], app[256], addr[64], hid[64];
	json_escape(name, sizeof(name), host->host_name ? host->host_name : "");
	json_escape(app, sizeof(app), host->running_app_name ? host->running_app_name : "");
	json_escape(addr, sizeof(addr), host->host_addr ? host->host_addr : "");
	json_escape(hid, sizeof(hid), id);
	printf("{\"ok\":true,\"state\":\"%s\",\"name\":\"%s\",\"app\":\"%s\",\"host\":\"%s\",\"host_id\":\"%s\"}\n",
		chiaki_discovery_host_state_string(host->state), name, app, addr, hid);
	fflush(stdout);
	pthread_mutex_unlock(&g_disc_mutex);
}

static int cmd_discover(int argc, char **argv)
{
	const char *host = arg_get(argc, argv, "--host", NULL);
	bool broadcast = false;
	for(int i = 2; i < argc; i++)
		if(strcmp(argv[i], "--broadcast") == 0)
			broadcast = true;
	if(!host && !broadcast)
	{
		fprintf(stderr, "discover: --host IP or --broadcast is required\n");
		return 2;
	}
	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_port = htons(CHIAKI_DISCOVERY_PORT_PS5);
	if(broadcast)
		addr.sin_addr.s_addr = htonl(INADDR_BROADCAST);
	else if(inet_pton(AF_INET, host, &addr.sin_addr) != 1)
	{
		fprintf(stderr, "discover: --host must be an IPv4 address\n");
		return 2;
	}
	ChiakiDiscovery discovery;
	if(chiaki_discovery_init(&discovery, &g_log, AF_INET) != CHIAKI_ERR_SUCCESS)
		return 1;
	ChiakiDiscoveryThread thread;
	bool ps5_only = true;
	if(chiaki_discovery_thread_start(&thread, &discovery, discovery_cb, &ps5_only) != CHIAKI_ERR_SUCCESS)
	{
		chiaki_discovery_fini(&discovery);
		return 1;
	}
	ChiakiDiscoveryPacket packet;
	memset(&packet, 0, sizeof(packet));
	packet.cmd = CHIAKI_DISCOVERY_CMD_SRCH;
	packet.protocol_version = CHIAKI_DISCOVERY_PROTOCOL_VERSION_PS5;
	// UDP can drop: ask up to three times (duplicates are filtered in the
	// callback). One console: stop the moment it has answered (usually a few
	// ms) instead of always waiting the full time. Broadcast: collect for 1.2 s.
	const int resend_ms[] = { 0, 300, 700 };
	const int budget_ms = broadcast ? 1200 : 1000;
	int sent = 0;
	for(int t = 0; t < budget_ms; t += 10)
	{
		if(sent < 3 && t >= resend_ms[sent])
		{
			chiaki_discovery_send(&discovery, &packet, (struct sockaddr *)&addr, sizeof(addr));
			sent++;
		}
		if(!broadcast)
		{
			pthread_mutex_lock(&g_disc_mutex);
			int n = g_seen_count;
			pthread_mutex_unlock(&g_disc_mutex);
			if(n > 0)
				break;
		}
		struct timespec ts = { 0, 10 * 1000 * 1000 };
		nanosleep(&ts, NULL);
	}
	chiaki_discovery_thread_stop(&thread);
	pthread_mutex_lock(&g_disc_mutex);
	int found = g_seen_count;
	pthread_mutex_unlock(&g_disc_mutex);
	if(!found && !broadcast)
		printf("{\"ok\":true,\"state\":\"offline\"}\n");
	chiaki_discovery_fini(&discovery);
	return 0;
}

// ---------------------------------------------------------------- main

static void log_cb(ChiakiLogLevel level, const char *msg, void *user)
{
	(void)user;
	fprintf(stderr, "[%c] %s\n", chiaki_log_level_char(level), msg);
}

int main(int argc, char **argv)
{
	signal(SIGPIPE, SIG_IGN);
	const char *lv = getenv("CHIAKI_WEBD_VERBOSE");
	uint32_t mask = (lv && *lv == '1') ? CHIAKI_LOG_ALL : (CHIAKI_LOG_ALL & ~CHIAKI_LOG_VERBOSE & ~CHIAKI_LOG_DEBUG);
	chiaki_log_init(&g_log, mask, log_cb, NULL);

	if(chiaki_lib_init() != CHIAKI_ERR_SUCCESS)
	{
		fprintf(stderr, "chiaki_lib_init failed\n");
		return 1;
	}
	if(argc < 2)
	{
		fprintf(stderr, "usage: chiaki-webd stream|regist|wake|discover [options]\n");
		return 2;
	}
	if(strcmp(argv[1], "stream") == 0) return cmd_stream(argc, argv);
	if(strcmp(argv[1], "regist") == 0) return cmd_regist(argc, argv);
	if(strcmp(argv[1], "wake") == 0) return cmd_wake(argc, argv);
	if(strcmp(argv[1], "discover") == 0) return cmd_discover(argc, argv);
	fprintf(stderr, "unknown subcommand %s\n", argv[1]);
	return 2;
}

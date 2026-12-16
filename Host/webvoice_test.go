// SPDX-License-Identifier: GPL-3.0-only

package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestVoiceRejectsOtherOriginsAndHosts(t *testing.T) {
	for _, tt := range []struct{ host, path, origin string }{
		{webAddr, "/voice", ""},
		{webAddr, "/voice", "https://example.com"},
		{webAddr, "/voice", "https://pocketdive.ai"},
		{webAddr, "/voice", "https://www.pocketdive-jvh.vercel.app"},
		{webAddr, "/voice", "http://pocketdive-jvh.vercel.app"},
		{webAddr, "/voice", "https://pocketdive-jvh.vercel.app.example.org"},
		{webAddr, "/voice", "http://127.0.0.1:5173"},
		{"example.com", "/voice", webOrigin},
		{webAddr, "/session", webOrigin},
		{webAddr, "/voice?extra=1", webOrigin},
	} {
		r := httptest.NewRequest(http.MethodGet, tt.path, nil)
		r.Host = tt.host
		r.Header.Set("Origin", tt.origin)
		w := httptest.NewRecorder()
		(&voiceHandler{}).ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Errorf("unexpected status %v for %v", w.Code, tt)
		}
	}
}
func TestVoiceProofAndPeak(t *testing.T) {
	key := []byte(strings.Repeat("a", 32))
	proof := webMAC(key, "browser", "000000")
	if bytes.Equal(proof, webMAC(key, "mac", "000000")) || bytes.Equal(proof, webMAC(key, "browser", "000001")) {
		t.Fatal("proof must bind to role and comparison code")
	}
	if audioPeak([]byte{0, 128, 0, 127}) != 32768 || audioPeak([]byte{0, 0}) != 0 {
		t.Fatal("signed little endian peak")
	}
}

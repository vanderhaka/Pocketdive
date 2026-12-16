// SPDX-License-Identifier: GPL-3.0-only

package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
)

func TestMenuPairingOrigin(t *testing.T) {
	for local, want := range map[bool]string{false: "https://pocketdive-jvh.vercel.app", true: "http://127.0.0.1:5173"} {
		room, invite := newPocketRoom(local)
		secret, ok := strings.CutPrefix(invite, want+"/#pocket=")
		key, err := b64.DecodeString(secret)
		if room.origin != want || !ok || err != nil || len(key) != 32 || roomForKey(want, key).id != room.id {
			t.Fatal("menu link and signaling room must share the expected origin and fragment key")
		}
	}
}

func TestPocketLocalAddresses(t *testing.T) {
	preferred := net.ParseIP("2001:db8:1::12")
	for _, tc := range []struct {
		address string
		keep    bool
	}{
		{"192.0.2.42", true},
		{"192.168.0.2", true},
		{"fd00::20", true},
		{"2001:db8:1::12", true},
		{"2001:db8:1::13", false},
	} {
		ip := net.ParseIP(tc.address)
		if usableLocalIP(ip, preferred) != tc.keep {
			t.Errorf("unexpected filter result for %s", tc.address)
		}
		if !usableLocalIP(ip, nil) {
			t.Errorf("fallback should keep %s when the OS has no default IPv6 source", tc.address)
		}
	}
}

func TestRetryOffer(t *testing.T) {
	for _, status := range []int{410, 503, 403, 409, 429} {
		synctest.Test(t, func(t *testing.T) {
			room, _ := newPocketRoom(true)
			var first string
			calls := 0
			room.client.Transport = simulatedCache(func(req *http.Request) (*http.Response, error) {
				calls++
				body, _ := io.ReadAll(req.Body)
				if calls == 1 {
					first = string(body)
				}
				if string(body) != first {
					t.Fatal("retry changed encrypted offer")
				}
				code := status
				if calls == 3 {
					code = 200
				}
				return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			})
			err := room.offer(context.Background(), "test", nil, nil)
			if status == 410 || status == 503 {
				if err != nil || calls != 3 {
					t.Fatalf("temporary %d did not recover", status)
				}
			} else if calls != 1 || err == nil {
				t.Fatalf("denied status %d retried", status)
			}
		})
	}
}

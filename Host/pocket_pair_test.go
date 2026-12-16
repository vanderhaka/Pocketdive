// SPDX-License-Identifier: GPL-3.0-only

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/webrtc/v4"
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

func TestRelaySetup(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status []int
		want   bool
	}{
		{"ready", []int{200}, true},
		{"room and hello still arriving", []int{410, 503, 503, 200}, true},
		{"two missed hellos", []int{503, 503, 200}, true},
		{"provider down", []int{503, 503, 503, 503}, false},
		{"denied", []int{403}, false},
		{"consumed", []int{409}, false},
		{"throttled", []int{429}, false},
		{"receipt lost after issuance", []int{502, 409}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				room, _ := newPocketRoom(true)
				var calls int
				room.client.Transport = simulatedCache(func(req *http.Request) (*http.Response, error) {
					var data map[string]string
					if json.NewDecoder(req.Body).Decode(&data) != nil || data["action"] != "turn" || data["id"] != room.id || data["owner"] != room.owner {
						t.Fatal("relay request changed rooms or owner")
					}
					if calls >= len(tc.status) {
						t.Fatal("unexpected retry")
					}
					code := tc.status[calls]
					calls++
					body := "{}"
					if code == 200 {
						body = `{"iceServers":[{"urls":["turn:turn.cloudflare.com:3478"]}]}`
					}
					return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}, nil
				})
				result, err := room.relay(context.Background())
				if (err == nil) != tc.want || (len(result.ICEServers) == 1) != tc.want || calls != len(tc.status) {
					t.Fatalf("got %d calls, %d servers and error %v", calls, len(result.ICEServers), err)
				}
			})
		})
	}
}

func TestRelayDeadline(t *testing.T) {
	for _, limit := range []time.Duration{100 * time.Millisecond, 9 * time.Second} {
		synctest.Test(t, func(t *testing.T) {
			room, _ := newPocketRoom(true)
			calls := 0
			room.client.Transport = simulatedCache(func(req *http.Request) (*http.Response, error) {
				calls++
				if calls == 1 {
					return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader("{}"))}, nil
				}
				<-req.Context().Done()
				return nil, req.Context().Err()
			})
			start := time.Now()
			ctx := context.Background()
			if limit < room.client.Timeout {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, limit)
				defer cancel()
			}
			_, err := room.relay(ctx)
			if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != limit || (limit < time.Second && calls != 1) {
				t.Fatalf("unexpected deadline: %v after %v (%d calls)", err, time.Since(start), calls)
			}
		})
	}
}

func TestICEGatheringWindow(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		wantRelay, relayOnly bool
		direct, relay, done  time.Duration
		want                 time.Duration
	}{
		{"normal completion", true, false, 100, 200, 250, 250},
		{"slow interface after both routes", true, false, 100, 250, 0, 1050},
		{"late relay", true, false, 100, 3600, 0, 4000},
		{"late direct", true, false, 2900, 50, 0, 3700},
		{"no requested relay", false, false, 150, 0, 0, 950},
		{"relay only", true, true, 0, 120, 0, 920},
		{"no usable routes", true, false, 0, 0, 0, 4000},
		{"no relay", true, false, 150, 0, 0, 4000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				gathered := make(chan struct{})
				candidates := make(chan webrtc.ICECandidateType, 2)
				if tc.direct > 0 {
					time.AfterFunc(tc.direct*time.Millisecond, func() { candidates <- webrtc.ICECandidateTypeSrflx })
				}
				if tc.relay > 0 {
					time.AfterFunc(tc.relay*time.Millisecond, func() { candidates <- webrtc.ICECandidateTypeRelay })
				}
				if tc.done > 0 {
					time.AfterFunc(tc.done*time.Millisecond, func() { close(gathered) })
				}
				start := time.Now()
				err := waitForICE(context.Background(), gathered, candidates, tc.wantRelay, tc.relayOnly)
				if err != nil || time.Since(start) != tc.want*time.Millisecond {
					t.Fatalf("gathering ended after %v with %v", time.Since(start), err)
				}
			})
		})
	}
}

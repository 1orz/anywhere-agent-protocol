package main

import (
	"context"
	"encoding/json"
	"github.com/coder/websocket"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestBridge(t *testing.T) {
	b := newBridge()
	b.upstream = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/backend-api/wham/usage" {
			t.Error("unexpected forwarded route")
		}
		w.WriteHeader(204)
	})
	srv := httptest.NewServer(b)
	defer srv.Close()
	check := func(path, origin string, want int) {
		t.Helper()
		r, _ := http.NewRequest("GET", srv.URL+path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatal(resp.StatusCode, want)
		}
	}
	check("/aa/app-server", "", 503)
	check("/aa/app-server", "null", 403)
	check(control+"/enroll", "", 404)
	check(b.prefix+control+"/pair", "", 404)
	check(b.prefix+control, "", 403)
	check(b.prefix+"/backend-api/wham/usage", "", 204)
	reg := register(t, srv, b, "enroll", "", "test", 200)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	dial := func(path, token string) *websocket.Conn {
		t.Helper()
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
		if err != nil {
			t.Fatal(err)
		}
		c.SetReadLimit(maxMessage)
		t.Cleanup(func() { c.CloseNow() })
		return c
	}
	host := dial(b.prefix+control, reg["remote_control_token"])
	for _, key := range []string{"invalid", b.key} {
		c := dial("/aa/app-server", "")
		var auth map[string]string
		if read(c, &auth) != nil {
			t.Fatal("no challenge")
		}
		nonce := auth["nonce"]
		c.Write(ctx, websocket.MessageText, []byte(proof(key, "client:"+nonce)))
		if key != b.key {
			if read(c, &auth) == nil {
				t.Fatal("accepted invalid proof")
			}
			continue
		}
		if read(c, &auth) != nil || auth["proof"] != proof(key, "server:"+nonce) {
			t.Fatal("bad proof")
		}
		req := `{"id":1,"method":"initialize"}`
		c.Write(ctx, websocket.MessageText, []byte(req))
		var e envelope
		if err := read(host, &e); err != nil || string(e.Message) != req || e.Seq != 1 {
			t.Fatal("bad client envelope")
		}
		answer := `{"id":1,"result":{}}`
		e.Type = "server_message_chunk"
		e.Message = nil
		e.Size = len(answer)
		e.Count = 2
		for i, part := range []string{answer[:6], answer[6:]} {
			e.Segment = &i
			e.Chunk = []byte(part)
			if err := send(host, e); err != nil {
				t.Fatal(err)
			}
			var ack envelope
			if read(host, &ack) != nil || ack.Type != "ack" || ack.Segment == nil || *ack.Segment != i {
				t.Fatal("bad ack")
			}
		}
		_, msg, err := c.Read(ctx)
		if err != nil || string(msg) != answer {
			t.Fatal("reassembly failed")
		}
		big := `{"text":"` + strings.Repeat("a", chunkSize) + `"}`
		if err := c.Write(ctx, websocket.MessageText, []byte(big)); err != nil {
			t.Fatal(err)
		}
		data := ""
		for i := 0; i < 2; i++ {
			var chunk envelope
			if read(host, &chunk) != nil || chunk.Seq != 2 || chunk.Segment == nil || *chunk.Segment != i {
				t.Fatal("bad segment")
			}
			data += string(chunk.Chunk)
		}
		if data != big {
			t.Fatal(io.ErrUnexpectedEOF)
		}
	}
}

func register(t *testing.T, srv *httptest.Server, b *bridge, route, server, installation string, status int) map[string]string {
	t.Helper()
	req, _ := http.NewRequest("POST", srv.URL+b.prefix+control+"/"+route, strings.NewReader(`{"installation_id":"`+installation+`","server_id":"`+server+`"}`))
	req.Header.Set("Authorization", "Bearer test-account-auth")
	req.Header.Set("x-codex-installation-id", installation)
	req.Header.Set("chatgpt-account-id", "fixture")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != status {
		t.Fatalf("%s returned %d, expected %d", route, res.StatusCode, status)
	}
	var body map[string]string
	if status == 200 {
		if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
	}
	return body
}

func dialPeer(t *testing.T, ctx context.Context, srv *httptest.Server, path, token string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}
func adapterPeer(t *testing.T, ctx context.Context, srv *httptest.Server, b *bridge, host *websocket.Conn) envelope {
	t.Helper()
	c := dialPeer(t, ctx, srv, "/aa/app-server", "")
	var auth map[string]string
	if read(c, &auth) != nil {
		t.Fatal("missing challenge")
	}
	nonce := auth["nonce"]
	if err := c.Write(ctx, websocket.MessageText, []byte(proof(b.key, "client:"+nonce))); err != nil {
		t.Fatal(err)
	}
	if read(c, &auth) != nil || auth["proof"] != proof(b.key, "server:"+nonce) {
		t.Fatal("bad proof")
	}
	if err := send(c, map[string]any{"id": 1, "method": "initialize"}); err != nil {
		t.Fatal(err)
	}
	var e envelope
	if err := read(host, &e); err != nil || e.Type != "client_message" {
		t.Fatalf("read client message: %v %s", err, e.Type)
	}
	e.Type = "server_message"
	e.Message = json.RawMessage(`{"id":1,"result":{}}`)
	if send(host, e) != nil {
		t.Fatal("host send")
	}
	var result map[string]any
	if err := read(c, &result); err != nil || result["id"] != float64(1) {
		t.Fatal("missing response", err)
	}
	var ack envelope
	if read(host, &ack) != nil || ack.Type != "ack" || ack.Client != e.Client {
		t.Fatal("missing ack")
	}
	return e
}

func TestAdapterReconnectAndHostRenewal(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	first := adapterPeer(t, ctx, srv, b, host)
	register(t, srv, b, "enroll", "", "test", 409)
	register(t, srv, b, "refresh", "unknown", "test", 403)
	register(t, srv, b, "refresh", reg["server_id"], "wrong", 403)
	refreshed := register(t, srv, b, "refresh", reg["server_id"], "test", 200)
	if refreshed["remote_control_token"] == reg["remote_control_token"] || refreshed["environment_id"] != reg["environment_id"] || refreshed["server_id"] != reg["server_id"] {
		t.Fatal("bad rotation")
	}
	// A malformed segment forces deliver to fail while the adapter reader is still alive.
	first.Type = "server_message_chunk"
	first.Seq++
	if send(host, first) != nil {
		t.Fatal("push")
	}
	seen := map[string]bool{}
	for range 2 {
		var event envelope
		if err := read(host, &event); err != nil {
			t.Fatal(err)
		}
		if event.Client != first.Client {
			t.Fatal("wrong stream")
		}
		seen[event.Type] = true
	}
	if !seen["ack"] || !seen["client_closed"] {
		t.Fatal("incorrect teardown", seen)
	}
	second := adapterPeer(t, ctx, srv, b, host)
	if second.Client == first.Client {
		t.Fatal("stale stream")
	}
	b.mu.Lock()
	active := b.client
	b.mu.Unlock()
	active.conn.CloseNow()
	// Frames already in flight are still acknowledged after adapter close.
	second.Seq++
	if send(host, second) != nil {
		t.Fatal("push after close")
	}
	seen = map[string]bool{}
	for range 2 {
		var e envelope
		if err := read(host, &e); err != nil {
			t.Fatal(err)
		}
		seen[e.Type] = true
	}
	if !seen["ack"] || !seen["client_closed"] {
		t.Fatal("duplicate close or missing ack")
	}
	adapterPeer(t, ctx, srv, b, host)
}

func TestSilentHostEvicted(t *testing.T) {
	b := newBridge()
	b.pingInterval = 30 * time.Millisecond
	b.pongTimeout = 80 * time.Millisecond
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"]) // never reads pings
	for {
		time.Sleep(20 * time.Millisecond)
		b.mu.Lock()
		gone := b.host == nil
		b.mu.Unlock()
		if gone {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("silent host stayed registered")
		}
	}
	b.mu.Lock()
	b.pingInterval = time.Minute
	b.mu.Unlock()
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	adapterPeer(t, ctx, srv, b, host)
}

func TestAuthenticatedReplacement(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	first := adapterPeer(t, ctx, srv, b, host)
	next := dialPeer(t, ctx, srv, "/aa/app-server", "")
	var auth map[string]string
	if read(next, &auth) != nil {
		t.Fatal("missing challenge")
	}
	b.mu.Lock()
	same := b.client.id == first.Client
	b.mu.Unlock()
	if !same {
		t.Fatal("unauthenticated replacement")
	}
	nonce := auth["nonce"]
	if next.Write(ctx, websocket.MessageText, []byte(proof(b.key, "client:"+nonce))) != nil || read(next, &auth) != nil {
		t.Fatal("reconnect")
	}
	var event envelope
	if read(host, &event) != nil || event.Type != "client_closed" || event.Client != first.Client {
		t.Fatal("stale stream not detached")
	}
	if send(next, map[string]any{"id": 1, "method": "initialize"}) != nil || read(host, &event) != nil || event.Client == first.Client || event.Type != "client_message" {
		t.Fatal("replacement unavailable")
	}
}

func TestEnvironmentProxy(t *testing.T) {
	if os.Getenv("AAP_PROXY_TEST") == "1" {
		b := newBridge()
		srv := httptest.NewServer(b)
		defer srv.Close()
		resp, err := http.Get(srv.URL + b.prefix + "/backend-api/test")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 502 {
			t.Fatal(resp.StatusCode)
		}
		return
	}
	requests := make(chan string, 1)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Method + " " + r.Host
		w.WriteHeader(502)
	}))
	defer proxy.Close()
	// ProxyFromEnvironment caches the first environment in the process.
	// Run the actual bridge transport in a fresh process.
	cmd := exec.Command(os.Args[0], "-test.run=^TestEnvironmentProxy$")
	cmd.Env = append(os.Environ(), "AAP_PROXY_TEST=1", "HTTPS_PROXY="+proxy.URL, "NO_PROXY=", "no_proxy=")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	select {
	case got := <-requests:
		if got != "CONNECT chatgpt.com:443" {
			t.Fatal(got)
		}
	default:
		t.Fatal("HTTPS proxy was ignored")
	}
}

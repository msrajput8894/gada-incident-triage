package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

type testResolver struct {
	addresses []netip.Addr
	err       error
}

func (resolver testResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return resolver.addresses, resolver.err
}

type testDialer struct {
	conn net.Conn
	err  error
}

func (dialer testDialer) DialContext(context.Context, string, string) (net.Conn, error) {
	return dialer.conn, dialer.err
}

func TestProxyRejectsNonConnectAndUnlistedHosts(t *testing.T) {
	handler := newProxyHandler(testResolver{}, testDialer{}, func(string, ...any) {})

	for _, request := range []*http.Request{
		httptest.NewRequest(http.MethodGet, "http://api.githubcopilot.com/", nil),
		httptest.NewRequest(http.MethodConnect, "http://unlisted.example:443", nil),
		httptest.NewRequest(http.MethodConnect, "http://api.business.githubcopilot.com:443", nil),
		httptest.NewRequest(http.MethodConnect, "http://api.githubcopilot.com:80", nil),
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code < http.StatusBadRequest {
			t.Fatalf("request %q returned status %d", request.Host, response.Code)
		}
	}
}

func TestProxyRejectsPrivateDNSAnswers(t *testing.T) {
	handler := newProxyHandler(
		testResolver{addresses: []netip.Addr{netip.MustParseAddr("10.43.0.1")}},
		testDialer{},
		func(string, ...any) {},
	)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(
		http.MethodConnect,
		"http://api.githubcopilot.com:443",
		nil,
	))

	if response.Code != http.StatusForbidden {
		t.Fatalf("expected private destination to be forbidden, got %d", response.Code)
	}
}

func TestProxyTunnelsApprovedConnect(t *testing.T) {
	for _, host := range []string{"api.githubcopilot.com", "api.individual.githubcopilot.com"} {
		t.Run(host, func(t *testing.T) {
			targetSide, echoSide := net.Pipe()
			defer targetSide.Close()
			defer echoSide.Close()

			handler := newProxyHandler(
				testResolver{addresses: []netip.Addr{netip.MustParseAddr("1.1.1.1")}},
				testDialer{conn: targetSide},
				func(string, ...any) {},
			)
			server := httptest.NewServer(handler)
			defer server.Close()

			go func() {
				data := make([]byte, 4)
				if _, err := io.ReadFull(echoSide, data); err == nil {
					_, _ = echoSide.Write(data)
				}
			}()

			client, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			if _, err := io.WriteString(client, "CONNECT "+host+":443 HTTP/1.1\r\nHost: "+host+":443\r\n\r\n"); err != nil {
				t.Fatal(err)
			}
			reader := bufio.NewReader(client)
			response, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != http.StatusOK {
				t.Fatalf("expected 200 tunnel, got %d", response.StatusCode)
			}
			if _, err := io.WriteString(client, "ping"); err != nil {
				t.Fatal(err)
			}
			result := make([]byte, 4)
			if _, err := io.ReadFull(reader, result); err != nil {
				t.Fatal(err)
			}
			if string(result) != "ping" {
				t.Fatalf("expected tunnel to echo ping, got %q", result)
			}
		})
	}
}

func TestIsPublicAddressRejectsReservedRanges(t *testing.T) {
	for _, value := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "192.0.2.1", "fc00::1"} {
		if isPublicAddress(netip.MustParseAddr(value)) {
			t.Errorf("expected %s to be rejected", value)
		}
	}
	if !isPublicAddress(netip.MustParseAddr("1.1.1.1")) {
		t.Fatal("expected public resolver address to be accepted")
	}
}

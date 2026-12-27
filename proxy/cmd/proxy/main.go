package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var allowedHosts = map[string]struct{}{
	"api.github.com":                   {},
	"api.githubcopilot.com":            {},
	"api.individual.githubcopilot.com": {},
	"slack.com":                        {},
}

const maxActiveTunnels = 32

var nonPublicRanges = mustPrefixes(
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
	"::/128",
	"::1/128",
	"64:ff9b::/96",
	"100::/64",
	"2001::/23",
	"2001:db8::/32",
	"2002::/16",
	"fc00::/7",
	"fe80::/10",
	"ff00::/8",
)

type lookupResolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

type contextDialer interface {
	DialContext(context.Context, string, string) (net.Conn, error)
}

func mustPrefixes(values ...string) []netip.Prefix {
	prefixes := make([]netip.Prefix, 0, len(values))
	for _, value := range values {
		prefixes = append(prefixes, netip.MustParsePrefix(value))
	}
	return prefixes
}

func isPublicAddress(address netip.Addr) bool {
	address = address.Unmap()
	if !address.IsValid() || !address.IsGlobalUnicast() || address.IsPrivate() || address.IsLoopback() ||
		address.IsLinkLocalUnicast() || address.IsLinkLocalMulticast() || address.IsMulticast() ||
		address.IsUnspecified() {
		return false
	}
	for _, prefix := range nonPublicRanges {
		if prefix.Contains(address) {
			return false
		}
	}
	if address.Is6() && !netip.MustParsePrefix("2000::/3").Contains(address) {
		return false
	}
	return true
}

func newProxyHandler(resolver lookupResolver, dialer contextDialer, logf func(string, ...any)) http.Handler {
	tunnels := make(chan struct{}, maxActiveTunnels)
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodConnect {
			http.Error(response, "CONNECT required", http.StatusMethodNotAllowed)
			return
		}

		host, port, err := net.SplitHostPort(request.Host)
		if err != nil || port != "443" {
			http.Error(response, "destination not allowed", http.StatusForbidden)
			return
		}
		host = strings.TrimSuffix(strings.ToLower(host), ".")
		if _, ok := allowedHosts[host]; !ok {
			logf("event=proxy_connect host=%q result=denied reason=host", host)
			http.Error(response, "destination not allowed", http.StatusForbidden)
			return
		}
		select {
		case tunnels <- struct{}{}:
			defer func() { <-tunnels }()
		default:
			http.Error(response, "proxy capacity reached", http.StatusServiceUnavailable)
			return
		}

		ctx, cancel := context.WithTimeout(request.Context(), 5*time.Second)
		defer cancel()
		addresses, err := resolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(addresses) == 0 {
			logf("event=proxy_connect host=%q result=denied reason=dns", host)
			http.Error(response, "destination unavailable", http.StatusBadGateway)
			return
		}

		var upstream net.Conn
		for _, address := range addresses {
			if !isPublicAddress(address) {
				logf("event=proxy_connect host=%q result=denied reason=non-public-address", host)
				http.Error(response, "destination not allowed", http.StatusForbidden)
				return
			}
			upstream, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort(address.String(), strconv.Itoa(443)))
			if err == nil {
				break
			}
		}
		if err != nil {
			logf("event=proxy_connect host=%q result=denied reason=connect", host)
			http.Error(response, "destination unavailable", http.StatusBadGateway)
			return
		}

		hijacker, ok := response.(http.Hijacker)
		if !ok {
			upstream.Close()
			http.Error(response, "proxy unavailable", http.StatusInternalServerError)
			return
		}
		client, buffered, err := hijacker.Hijack()
		if err != nil {
			upstream.Close()
			return
		}
		if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			client.Close()
			upstream.Close()
			return
		}
		if err := buffered.Flush(); err != nil {
			client.Close()
			upstream.Close()
			return
		}
		logf("event=proxy_connect host=%q result=allowed", host)
		tunnel(client, buffered.Reader, upstream)
	})
}

func tunnel(client net.Conn, buffered *bufio.Reader, upstream net.Conn) {
	copyDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(upstream, buffered)
		if closeWriter, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = closeWriter.CloseWrite()
		}
		close(copyDone)
	}()
	_, _ = io.Copy(client, upstream)
	_ = client.Close()
	_ = upstream.Close()
	<-copyDone
}

func main() {
	resolver := &net.Resolver{PreferGo: true}
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	logf := log.Printf
	handler := newProxyHandler(resolver, dialer, logf)
	server := &http.Server{
		Addr:              ":3128",
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    16 * 1024,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()

	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(fmt.Errorf("proxy server failed: %w", err))
	}
}

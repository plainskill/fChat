package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/plainskill/fchat/relay/relay"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	dbPath := flag.String("db", "relay.db", "SQLite database path")
	usageKey := flag.String("usage-key", "", "usage key for authentication (empty = no key required)")
	maxMsgAge := flag.Duration("max-msg-age", 168*time.Hour, "max message age before eviction")
	msgRate := flag.Float64("msg-rate", 1.0, "messages per second per client")
	msgBurst := flag.Int("msg-burst", 10, "message burst per client")
	maxConns := flag.Int64("max-conns", 0, "max concurrent connections (0 = unlimited)")
	trustedProxies := flag.Int("trusted-proxies", 0, "number of trusted reverse proxies (enables X-Forwarded-For trust)")
	origins := flag.String("allowed-origins", "", "comma-separated allowed origins (empty = allow all)")
	tlsCert := flag.String("tls-cert", "", "TLS certificate path (enables HTTPS/WSS)")
	tlsKey := flag.String("tls-key", "", "TLS private key path (enables HTTPS/WSS)")
	flag.Parse()

	storage, err := relay.NewStorage(*dbPath)
	if err != nil {
		log.Fatalf("failed to open database: %v", err)
	}
	defer storage.Close()

	var allowedOrigins []string
	if *origins != "" {
		allowedOrigins = strings.Split(*origins, ",")
	}

	hub := relay.NewHub(*usageKey, storage, *maxMsgAge, *msgRate, *msgBurst, *maxConns)
	go hub.Run()

	handler := relay.NewWebSocketHandler(hub, allowedOrigins, *trustedProxies)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})
	mux.Handle("/ws/", handler)
	mux.HandleFunc("/upload", relay.NewUploadHandler(allowedOrigins, *usageKey))

	server := &http.Server{
		Addr:    *addr,
		Handler: mux,
	}

	useTLS := *tlsCert != "" && *tlsKey != ""

	go func() {
		log.Printf("fChat relay listening on %s", *addr)
		if *usageKey != "" {
			log.Printf("usage key required")
		} else {
			log.Printf("no usage key configured — open access")
		}
		var err error
		if useTLS {
			log.Printf("TLS enabled")
			err = server.ListenAndServeTLS(*tlsCert, *tlsKey)
		} else {
			err = server.ListenAndServe()
		}
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	go hub.EvictLoop()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	log.Println("shutting down...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	hub.Close()
	server.Shutdown(ctx)
}

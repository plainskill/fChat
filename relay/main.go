package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/plainskill/fchat/relay/relay"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	maxMsgAge := flag.Duration("max-msg-age", 168*time.Hour, "max message age before eviction")
	maxRoomMsgs := flag.Int("max-room-msgs", 10000, "max messages per room ring buffer")
	flag.Parse()

	hub := relay.NewHub(*maxMsgAge, *maxRoomMsgs)
	go hub.Run()

	handler := relay.NewWebSocketHandler(hub)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})
	mux.Handle("/ws/", handler)

	server := &http.Server{
		Addr:    *addr,
		Handler: mux,
	}

	go func() {
		log.Printf("fChat relay listening on %s", *addr)
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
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
